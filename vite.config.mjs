import { defineConfig } from 'vite';
import { fromTreesStylex } from '@from-trees/ui/vite';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  plugins: fromTreesStylex({ rootDir, prefix: 'metis-' }),
  publicDir: false,
  build: {
    outDir: 'ui-assets/build',
    emptyOutDir: true,
    rollupOptions: {
      input: 'ui/repositories.jsx',
      preserveEntrySignatures: 'strict',
      output: { entryFileNames: 'assets/repositories.js' },
    },
  },
});
