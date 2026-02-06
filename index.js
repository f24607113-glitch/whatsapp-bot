/**
 * WhatsApp Forwarding Bot - With Configurable Delays
 * Adds random delays to appear more human-like
 */

const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode-terminal');
const { Client, LocalAuth } = require('whatsapp-web.js');
const winston = require('winston');

const CONFIG_PATH = path.resolve(__dirname, 'config.json');
if (!fs.existsSync(CONFIG_PATH)) {
  console.error('❌ Missing config.json. Copy config.example.json and edit it.');
  process.exit(1);
}

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

// Logging
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message }) => `${timestamp} [${level.toUpperCase()}]: ${message}`)
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: config.logFile || 'bot.log' })
  ]
});

// Forwarded messages store
const forwardedFile = path.resolve(__dirname, config.forwardedFile || 'forwarded.json');
function loadForwarded() {
  try {
    if (!fs.existsSync(forwardedFile)) return {};
    return JSON.parse(fs.readFileSync(forwardedFile, 'utf8') || '{}');
  } catch (e) {
    logger.warn('Could not load forwarded file, starting fresh: ' + e.message);
    return {};
  }
}
function saveForwarded(store) {
  try {
    fs.writeFileSync(forwardedFile, JSON.stringify(store, null, 2), 'utf8');
  } catch (e) {
    logger.warn('Could not save forwarded file: ' + e.message);
  }
}
const forwarded = loadForwarded();

// WhatsApp client
const client = new Client({
  authStrategy: new LocalAuth({ clientId: config.auth?.clientId || 'whatsapp-forward-bot' }),
  puppeteer: {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--window-size=1280,800']
  }
});

// Normalize strings
const normalize = s => (s || '').toString().trim().toLowerCase();

// Get delay settings from config (with defaults)
const MIN_DELAY = config.forwardDelay?.min || 5000;  // Default: 2 seconds
const MAX_DELAY = config.forwardDelay?.max || 10000;  // Default: 5 seconds

// Prepare mapping lookup
let mappings = [];
if (Array.isArray(config.mappings)) {
  mappings = config.mappings.map(m => ({
    source: normalize(m.source),
    target: m.target,
    prependSourceName: m.prependSourceName ?? false
  }));
  logger.info(`Loaded ${mappings.length} mapping(s)`);
} else {
  logger.error('❌ No mappings found in config.json!');
}

// QR code
client.on('qr', qr => {
  console.log('\n========================================');
  console.log('📱 SCAN THIS QR CODE WITH WHATSAPP:');
  console.log('========================================');
  qrcode.generate(qr, { small: true });
  console.log('========================================\n');
});

// Ready
client.on('ready', async () => {
  console.log('\n✅ WhatsApp client is READY!\n');
  logger.info('WhatsApp client is ready.');
  
  console.log('📋 Your Mappings:');
  mappings.forEach((m, idx) => {
    console.log(`  ${idx + 1}. "${m.source}" → "${m.target}"`);
  });
  console.log('');
  
  console.log('⏱️  Forward Delay: ' + MIN_DELAY + 'ms to ' + MAX_DELAY + 'ms');
  console.log('   (Adjust in config.json under "forwardDelay")');
  console.log('');

  try {
    const chats = await client.getChats();
    const groups = chats.filter(c => c.isGroup);
    
    if (groups.length === 0) {
      console.log('⚠️  WARNING: No group chats found!');
    } else {
      console.log(`📱 Found ${groups.length} groups`);
      console.log('🤖 Bot is now monitoring messages...\n');
    }
  } catch (err) {
    logger.error('Error listing chats: ' + err.message);
  }
});

// Resolve target ID
async function resolveTargetChatId(targetName) {
  if (!targetName) return null;
  
  const t = targetName.trim();
  
  // If it's already an ID
  if (t.endsWith('@g.us') || t.endsWith('@c.us')) {
    return t;
  }
  
  const chats = await client.getChats();
  const groups = chats.filter(c => c.isGroup);
  
  // Try exact match
  let found = groups.find(g => g.name === targetName);
  if (found) return found.id._serialized;
  
  // Try normalized match
  const targetNorm = normalize(targetName);
  found = groups.find(g => normalize(g.name) === targetNorm);
  if (found) return found.id._serialized;
  
  // Try partial match
  found = groups.find(g => normalize(g.name).includes(targetNorm));
  if (found) return found.id._serialized;
  
  logger.error(`Could not find target group: "${targetName}"`);
  return null;
}

// Generate random delay between min and max
function getRandomDelay() {
  return Math.floor(Math.random() * (MAX_DELAY - MIN_DELAY + 1)) + MIN_DELAY;
}

// Sleep function
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Forward message with delay
async function forwardMessage(message, targetId) {
  const maxRetries = 3;
  let lastError;
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // Add human-like delay before forwarding
      const delay = getRandomDelay();
      logger.info(`⏳ Waiting ${(delay/1000).toFixed(1)}s before forwarding (attempt ${attempt}/${maxRetries})...`);
      await sleep(delay);
      
      // Use WhatsApp's native forward function
      await message.forward(targetId);
      
      logger.info(`✅ Message forwarded successfully on attempt ${attempt}`);
      return true;
      
    } catch (err) {
      lastError = err;
      logger.warn(`Forward attempt ${attempt}/${maxRetries} failed: ${err.message}`);
      
      if (attempt < maxRetries) {
        const retryDelay = 1000 * attempt;
        logger.info(`Retrying in ${retryDelay/1000}s...`);
        await sleep(retryDelay);
      }
    }
  }
  
  logger.error(`❌ All ${maxRetries} forward attempts failed: ${lastError.message}`);
  return false;
}

// Message handler
client.on('message', async message => {
  try {
    if (message.fromMe) return;
    
    const msgId = message.id?._serialized || '<no-id>';
    const chat = await message.getChat();
    
    if (!chat.isGroup) return;
    
    const groupName = normalize(chat.name || '');
    
    logger.info(`📨 Message from "${chat.name}" (type: ${message.type})`);
    
    // Find mapping
    const mapping = mappings.find(m => m.source === groupName);
    if (!mapping) {
      logger.debug(`No mapping for "${chat.name}"`);
      return;
    }
    
    const targetId = await resolveTargetChatId(mapping.target);
    if (!targetId) {
      logger.warn(`Target not found: "${mapping.target}"`);
      return;
    }
    
    // Check duplicates
    if (forwarded[msgId]) {
      logger.debug(`Already forwarded: ${msgId}`);
      return;
    }
    
    let success = false;
    let messageType = message.type || 'unknown';
    
    // Forward the message with delay
    logger.info(`📤 Forwarding ${messageType} message...`);
    success = await forwardMessage(message, targetId);
    
    // Record
    forwarded[msgId] = {
      forwardedAt: new Date().toISOString(),
      type: messageType,
      success: success
    };
    saveForwarded(forwarded);
    
    if (success) {
      console.log(`✅ Forwarded: ${chat.name} → ${mapping.target} (${messageType})`);
    } else {
      console.log(`❌ Failed to forward ${messageType} from ${chat.name}`);
    }
    
  } catch (err) {
    logger.error('Message handler error: ' + err.message);
    console.error(err.stack);
  }
});

client.on('auth_failure', msg => {
  console.error('❌ Auth failed:', msg);
  logger.error('Auth failure: ' + msg);
});

client.on('disconnected', reason => {
  console.warn('⚠️  Disconnected:', reason);
  logger.warn('Disconnected: ' + reason);
});

client.on('error', err => {
  console.error('❌ Client error:', err.message);
  logger.error('Client error: ' + err.message);
});

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('\n👋 Shutting down...');
  await client.destroy();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('\n👋 Shutting down...');
  await client.destroy();
  process.exit(0);
});

console.log('🚀 Starting WhatsApp forwarding bot...');
console.log('📝 Using message.forward() with random delays');
console.log('⚠️  Note: Forwarded messages will show "Forwarded" label in WhatsApp');
console.log('Press Ctrl+C to stop\n');

client.initialize();