#!/usr/bin/env node

import { runCli } from './docs-ai/cli.mjs';
import { diagnosticErrorMessage } from './lib/diagnostic-error-message.ts';

try {
	await runCli(process.argv.slice(2));
} catch (error) {
	console.error(diagnosticErrorMessage(error));
	process.exitCode = 1;
}
