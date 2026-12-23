import { defineConfig } from 'vitest/config';
import path from 'path';
import { parentDistStub, parentSrcToDistRedirect } from './vite-plugins.js';

const PARENT_SRC = path.resolve(import.meta.dirname, '../src');
const PARENT_DIST = path.resolve(import.meta.dirname, '../dist');

export default defineConfig({
  plugins: [parentDistStub(), parentSrcToDistRedirect(PARENT_SRC, PARENT_DIST)],
  resolve: {
    alias: {
      '@parent': PARENT_DIST,
    },
  },
  test: {
    name: 'scripts',
    environment: 'node',
    setupFiles: [],
    // Files share a worker and its module state, which saves a worker start per file. A test that
    // changes module state must reset it, and one that stubs an env var must unstub it; spies are
    // restored before each test. Not `unstubEnvs`: it undoes `beforeAll` stubs, such as the one that
    // keeps judge-consolidated.test.ts off the real Anthropic API.
    isolate: false,
    restoreMocks: true,
    include: ['scripts/__tests__/**/*.test.ts'],
    exclude: ['node_modules/**', '.claude/**'],
  },
});
