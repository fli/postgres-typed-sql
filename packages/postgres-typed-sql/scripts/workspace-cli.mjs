#!/usr/bin/env node

// pnpm links workspace commands before the first build creates dist.
// The public archive keeps its existing direct dist/cli.js entry point.
import '../dist/cli.js'
