import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  // Where `npm run dev` sends /api and /uploads: the local API by default, or
  // e.g. API_TARGET=https://85-159-209-33.sslip.io to use the server's data.
  const env = loadEnv(mode, process.cwd(), '');
  const target = env.API_TARGET || 'http://localhost:3000';
  const proxy = {
    target,
    changeOrigin: true,
    // The API refuses cross-site form posts (logo upload) by comparing Origin
    // with Host; changeOrigin rewrites Host, so rewrite Origin to match.
    headers: { origin: target },
  };

  return {
    plugins: [react()],
    optimizeDeps: {
      exclude: ['lucide-react'],
    },
    server: {
      proxy: {
        '/api': proxy,
        '/uploads': proxy,
      },
    },
  };
});
