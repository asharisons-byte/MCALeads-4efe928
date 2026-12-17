import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'lucide-react',
        'firebase/app',
        'firebase/auth',
        'recharts',
        'xlsx',
        '@mui/material',
        '@telnyx/webrtc',
        '@vis.gl/react-google-maps',
      ],
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            const normalizedId = id.replace(/\\/g, '/');
            if (!normalizedId.includes('/node_modules/')) return;

            if (
              normalizedId.includes('/node_modules/react/') ||
              normalizedId.includes('/node_modules/react-dom/') ||
              normalizedId.includes('/node_modules/scheduler/')
            ) {
              return 'vendor-react';
            }
            if (
              normalizedId.includes('/node_modules/react-is/') ||
              normalizedId.includes('/node_modules/prop-types/') ||
              normalizedId.includes('/node_modules/clsx/') ||
              normalizedId.includes('/node_modules/hoist-non-react-statics/') ||
              normalizedId.includes('/node_modules/@babel/runtime/') ||
              normalizedId.includes('/node_modules/tslib/')
            ) {
              return 'vendor-ui-utils';
            }
            if (
              normalizedId.includes('/node_modules/firebase/') ||
              normalizedId.includes('/node_modules/@firebase/')
            ) {
              return 'vendor-firebase';
            }
            if (
              normalizedId.includes('/node_modules/recharts/') ||
              normalizedId.includes('/node_modules/d3-') ||
              normalizedId.includes('/node_modules/victory-vendor/') ||
              normalizedId.includes('/node_modules/recharts-scale/') ||
              normalizedId.includes('/node_modules/decimal.js-light/')
            ) {
              return 'vendor-charts';
            }
            if (
              normalizedId.includes('/node_modules/@mui/') ||
              normalizedId.includes('/node_modules/@emotion/')
            ) {
              return 'vendor-mui';
            }
            if (normalizedId.includes('/node_modules/lucide-react/')) {
              return 'vendor-icons';
            }
            if (normalizedId.includes('/node_modules/@vis.gl/react-google-maps/')) {
              return 'vendor-maps';
            }
            if (normalizedId.includes('/node_modules/@telnyx/webrtc/')) {
              return 'vendor-telnyx';
            }
            if (normalizedId.includes('/node_modules/xlsx/')) {
              return 'vendor-excel';
            }
            if (
              normalizedId.includes('/node_modules/motion/') ||
              normalizedId.includes('/node_modules/framer-motion/')
            ) {
              return 'vendor-motion';
            }
          },
        },
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true as const,
      hmr: false,
      watch: {},
    },
  };
});
