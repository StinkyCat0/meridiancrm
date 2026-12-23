const fs = require("node:fs");

const LOG_DIR = "/home/ssourin/meridian-crm-logs";

fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });

module.exports = {
  apps: [
    {
      name: "meridian-crm",
      cwd: "/home/ssourin/Projects/meridianCRM/apps/api",
      script: "dist/server.js",
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      max_memory_restart: "512M",
      kill_timeout: 5000,
      out_file: `${LOG_DIR}/meridian-crm.out.log`,
      error_file: `${LOG_DIR}/meridian-crm.error.log`,
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: "production",
        HOST: "127.0.0.1",
        PORT: 4000,
        COOKIE_SECURE: "1",
        TRUST_PROXY: "127.0.0.1",
        CORS_ORIGINS: "https://crm.meridianstudios.org",
        SERVE_WEB: "0",
        DATABASE_URL: "file:/home/ssourin/meridian-crm-data/meridian.db",
        WEB_APP_URL: "https://crm.meridianstudios.org",
        WEBSITE_STUDIO_URL: "http://127.0.0.1:2000",
        WEBSITE_PUBLIC_URL: "https://meridianstudios.org",
        ALLOW_PUBLIC_REGISTRATION: "0",
        DOTENV_CONFIG_PATH: "/home/ssourin/meridian-crm-data/crm.env",
      },
      env_production: {
        NODE_ENV: "production",
        HOST: "127.0.0.1",
        PORT: 4000,
        COOKIE_SECURE: "1",
        TRUST_PROXY: "127.0.0.1",
        CORS_ORIGINS: "https://crm.meridianstudios.org",
        SERVE_WEB: "0",
        DATABASE_URL: "file:/home/ssourin/meridian-crm-data/meridian.db",
        WEB_APP_URL: "https://crm.meridianstudios.org",
        WEBSITE_STUDIO_URL: "http://127.0.0.1:2000",
        WEBSITE_PUBLIC_URL: "https://meridianstudios.org",
        ALLOW_PUBLIC_REGISTRATION: "0",
        DOTENV_CONFIG_PATH: "/home/ssourin/meridian-crm-data/crm.env",
      },
    },
  ],
};
