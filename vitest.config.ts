import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC compiles TypeScript so Nest's constructor injection gets emitDecoratorMetadata output.
export default defineConfig({
  oxc: false,
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    environment: 'node',
    projects: [
      { extends: true, test: { name: 'unit', include: ['src/**/*.spec.ts'] } },
      {
        extends: true,
        test: { name: 'e2e', include: ['test/**/*.e2e-spec.ts'], globalSetup: ['test/database/global-setup.ts'] },
      },
    ],
  },
});
