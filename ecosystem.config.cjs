const path = require('path');
const fs = require('fs');

// Load .env into process.env if values are not already set.
// Unlike server.sh, whose sourcing overwrites shell exports, this keeps a value
// already in the environment.
// This ensures PM2 auto-restarts (which bypass server.sh) still pick up PORT,
// FAST_STORAGE, SLOW_STORAGE, PM2_MAX_MEMORY, etc.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    // A blank storage variable counts as unset, so the file can fill it (#3038).
    const blankStorage = ['FAST_STORAGE', 'SLOW_STORAGE', 'INSTANCE_DATA_FOLDER'].includes(m && m[1]) && !(process.env[m[1]] || '').trim();
    if (m && (!(m[1] in process.env) || blankStorage)) {
      // Strip surrounding quotes if present
      process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  }
}

// #3038: a data folder is required, with no ./data fallback: FAST_STORAGE, or the
// legacy INSTANCE_DATA_FOLDER alone (accepted with one deprecation warning; both
// unset or blank is refused). SLOW_STORAGE is forwarded only when it is set: left out,
// the server defaults it to FAST_STORAGE and logs its one warning.
const fastSet = (process.env.FAST_STORAGE || '').trim() !== '';
const legacySet = (process.env.INSTANCE_DATA_FOLDER || '').trim() !== '';
const fastStorage = fastSet ? process.env.FAST_STORAGE : legacySet ? process.env.INSTANCE_DATA_FOLDER : '';
if (!fastStorage) {
  throw new Error(
    'FAST_STORAGE is not set. It is required: ngdpbase no longer falls back to ./data. ' +
    'Set FAST_STORAGE in the environment or in .env to your instance data folder, for example FAST_STORAGE=/srv/ngdpbase/data. ' +
    'The older name INSTANCE_DATA_FOLDER is also accepted, with a deprecation warning, when FAST_STORAGE is not set (#3038).'
  );
}
if (!fastSet) {
  console.warn(`[startup] INSTANCE_DATA_FOLDER is deprecated: using it as FAST_STORAGE (${fastStorage}). Rename INSTANCE_DATA_FOLDER to FAST_STORAGE (same value) to silence this (#3038)`);
}
// A value PM2 injected would hide the server's "SLOW_STORAGE is not set" warning (#3038).
const slowStorageEnv = (process.env.SLOW_STORAGE || '').trim() ? { SLOW_STORAGE: process.env.SLOW_STORAGE } : {};

// Derive PM2 app name from config files (mirrors server.sh priority):
//   1. ${FAST_STORAGE}/config/app-custom-config.json  ngdpbase.application-name
//   2. ./config/app-default-config.json               ngdpbase.application-name
//   3. PROJECT_NAME from .env
//   4. Directory basename
function readAppName() {
  // Resolve FAST_STORAGE relative to __dirname if it's a relative path
  const rawFast = fastStorage;
  const fastDir = path.isAbsolute(rawFast) ? rawFast : path.join(__dirname, rawFast);
  const candidates = [
    path.join(fastDir, 'config', 'app-custom-config.json'),
    path.join(__dirname, 'config', 'app-default-config.json'),
  ];
  for (const cfgPath of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const name = cfg['ngdpbase.application-name'] || cfg['ngdpbase.applicationName'];
      if (name) return name;
    } catch (_) { /* file absent or unparseable — try next */ }
  }
  return process.env.PROJECT_NAME || path.basename(__dirname);
}
const appName = readAppName();

module.exports = {
  apps: [{
    name: appName,
    script: 'dist/src/app.js',
    cwd: __dirname,

    // Run pre-compiled JavaScript from dist/ (no tsx needed)
    // IMPORTANT: Run 'npm run build' before starting with PM2

    // Environment — PORT and storage paths read from .env above; forwarded
    // explicitly so PM2 auto-restarts inherit the correct values.
    env: {
      NODE_ENV: 'production',
      PORT: process.env.PORT || '3000',
      FAST_STORAGE: fastStorage,
      ...slowStorageEnv
    },
    env_development: {
      NODE_ENV: 'development',
      PORT: process.env.PORT || '3000',
      FAST_STORAGE: fastStorage,
      ...slowStorageEnv
    },
    env_production: {
      NODE_ENV: 'production',
      PORT: process.env.PORT || '3000',
      FAST_STORAGE: fastStorage,
      ...slowStorageEnv
    },

    // Logging - use FAST_STORAGE (operational data dir)
    out_file: path.join(fastStorage, 'logs/pm2-out.log'),
    error_file: path.join(fastStorage, 'logs/pm2-error.log'),
    log_file: path.join(fastStorage, 'logs/pm2-combined.log'),

    // Log rotation
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    merge_logs: true,

    // Process management
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    watch: false,
    max_memory_restart: process.env.PM2_MAX_MEMORY || '4G',

    // Error handling
    min_uptime: '10s',
    max_restarts: 10,
    restart_delay: 4000
  }]
};
