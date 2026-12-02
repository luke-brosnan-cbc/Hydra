#!/usr/bin/env node
import { start } from './start.js';

start().catch((err) => {
  console.error(`hydra: ${err.message}`);
  process.exitCode = 1;
});
