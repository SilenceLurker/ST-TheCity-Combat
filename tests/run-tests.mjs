import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const testsRoot = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(testsRoot, '..');

function collectTestFiles(directory) {
    const files = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const absolutePath = join(directory, entry.name);
        if (entry.isDirectory()) {
            files.push(...collectTestFiles(absolutePath));
        } else if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
            files.push(absolutePath);
        }
    }
    return files;
}

const testFiles = collectTestFiles(testsRoot).sort((left, right) => left.localeCompare(right));
if (testFiles.length === 0) {
    console.error('No test files found under tests/.');
    process.exit(2);
}

const result = spawnSync(process.execPath, ['--test', '--test-concurrency=4', ...testFiles], {
    cwd: repositoryRoot,
    env: process.env,
    stdio: 'inherit',
});

if (result.error) {
    console.error(result.error.message);
    process.exit(1);
}

process.exit(result.status ?? 1);
