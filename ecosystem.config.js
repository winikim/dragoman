module.exports = {
  apps: [
    {
      name: 'dragoman',
      script: 'src/index.ts',
      interpreter: './node_modules/.bin/tsx',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',
      restart_delay: 3000,
      kill_timeout: 10000,
      wait_ready: false,
      listen_timeout: 15000,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
      },
      out_file: './logs/dragoman.out.log',
      error_file: './logs/dragoman.err.log',
      merge_logs: true,
      time: true,
    },
  ],
};
