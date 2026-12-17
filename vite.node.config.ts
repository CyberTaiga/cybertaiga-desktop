import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';

/**
 * Builds the Electron main process (--mode main) or the preload (--mode preload) as a
 * single CommonJS file. The preload must be self-contained: sandboxed preloads can only
 * require 'electron'.
 */
const external = ['electron', ...builtinModules, ...builtinModules.map((m) => `node:${m}`)];

export default defineConfig(({ mode }) => {
  const target = mode === 'preload' ? 'preload' : 'main';
  return {
  // Production code must never see development defines: both targets build in production mode.
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    outDir: `dist/${target}`,
    emptyOutDir: true,
    target: 'node22',
    minify: false,
    sourcemap: false,
    ssr: true,
    lib: {
      entry: target === 'preload' ? 'src/preload/preload.ts' : 'src/main/main.ts',
      formats: ['cjs'],
      fileName: () => `${target}.cjs`,
    },
    rollupOptions: { external, output: { codeSplitting: false } },
  },
  ssr: { noExternal: true },
  };
});
