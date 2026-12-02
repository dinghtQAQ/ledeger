import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const testSiteKey = '1x00000000000000000000AA';

function runNode(script, args, env = {}) {
	return spawnSync(process.execPath, [script, ...args], {
		cwd: root,
		encoding: 'utf8',
		env: { ...process.env, ...env },
	});
}

test('production builds reject a missing or test Turnstile site key', () => {
	const missing = runNode('scripts/build.mjs', [], { RELEASE_ENV: 'production', VITE_TURNSTILE_SITE_KEY: '' });
	const testKey = runNode('scripts/build.mjs', [], { RELEASE_ENV: 'production', VITE_TURNSTILE_SITE_KEY: testSiteKey });
	assert.notEqual(missing.status, 0);
	assert.notEqual(testKey.status, 0);
	assert.match(`${missing.stdout}${missing.stderr}`, /non-test VITE_TURNSTILE_SITE_KEY/);
});

test('a production bundle contains the configured site key instead of the test key', () => {
	const productionKey = '0x4AAAAAAA-production';
	const build = runNode('scripts/build.mjs', [], { RELEASE_ENV: 'production', VITE_TURNSTILE_SITE_KEY: productionKey });
	assert.equal(build.status, 0, build.stderr);
	const bundle = fs.readdirSync(path.join(root, 'dist', 'assets')).filter((name) => name.endsWith('.js')).map((name) => fs.readFileSync(path.join(root, 'dist', 'assets', name), 'utf8')).join('\n');
	assert.match(bundle, new RegExp(productionKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
	assert.doesNotMatch(bundle, new RegExp(testSiteKey));
});

test('release gates verify the production config and built SPA assets', () => {
	const build = spawnSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['run', 'build'], {
		cwd: root,
		stdio: 'ignore',
		shell: process.platform === 'win32',
	});
	assert.equal(build.status, 0);
	const result = runNode('scripts/verify-release-gates.mjs', ['--config', 'wrangler.production.example.jsonc'], {
		VITE_TURNSTILE_SITE_KEY: '0x4AAAAAAA-production',
	});
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /ASSETS/);
	const config = fs.readFileSync(path.join(root, 'wrangler.production.example.jsonc'), 'utf8');
	assert.match(config, /"directory": "\.\/dist"/);
	assert.match(config, /"binding": "ASSETS"/);
	assert.match(config, /"run_worker_first": true/);
});

test('production config generation takes deployment values from the environment', () => {
	const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ledeger-production-config-'));
	const outputPath = path.join(outputDirectory, 'wrangler.production.jsonc');

	try {
		const result = runNode('scripts/prepare-production-config.mjs', ['--output', outputPath], {
			CLOUDFLARE_D1_DATABASE_ID: 'database-id-from-github',
			LEDGER_TIMEZONE: 'America/New_York',
		});
		assert.equal(result.status, 0, result.stderr);

		const config = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
		assert.equal(config.d1_databases[0].database_id, 'database-id-from-github');
		assert.equal(config.d1_databases[0].binding, 'DB');
		assert.equal(config.d1_databases[0].database_name, 'ledeger-db');
		assert.equal(config.vars.LEDGER_TIMEZONE, 'America/New_York');
		assert.equal(config.assets.binding, 'ASSETS');
	} finally {
		fs.rmSync(outputDirectory, { recursive: true, force: true });
	}
});

test('production config generation rejects missing deployment values', () => {
	const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ledeger-production-config-'));
	const outputPath = path.join(outputDirectory, 'wrangler.production.jsonc');

	try {
		const missingDatabaseId = runNode('scripts/prepare-production-config.mjs', ['--output', outputPath], {
			CLOUDFLARE_D1_DATABASE_ID: '',
			LEDGER_TIMEZONE: 'Asia/Shanghai',
		});
		const missingTimezone = runNode('scripts/prepare-production-config.mjs', ['--output', outputPath], {
			CLOUDFLARE_D1_DATABASE_ID: 'database-id-from-github',
			LEDGER_TIMEZONE: '',
		});

		assert.notEqual(missingDatabaseId.status, 0);
		assert.match(missingDatabaseId.stderr, /CLOUDFLARE_D1_DATABASE_ID/);
		assert.notEqual(missingTimezone.status, 0);
		assert.match(missingTimezone.stderr, /LEDGER_TIMEZONE/);
		const missingOutputValue = runNode('scripts/prepare-production-config.mjs', ['--output'], {
			CLOUDFLARE_D1_DATABASE_ID: 'database-id-from-github',
			LEDGER_TIMEZONE: 'Asia/Shanghai',
		});
		assert.notEqual(missingOutputValue.status, 0);
		assert.match(missingOutputValue.stderr, /--output requires a value/);
		assert.equal(fs.existsSync(outputPath), false);
	} finally {
		fs.rmSync(outputDirectory, { recursive: true, force: true });
	}
});

test('production preparation writes the Worker secrets used by the deployment', () => {
	const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ledeger-production-config-'));
	const outputPath = path.join(outputDirectory, 'wrangler.production.jsonc');
	const secretsPath = path.join(outputDirectory, 'production-secrets.json');

	try {
		const result = runNode('scripts/prepare-production-config.mjs', ['--output', outputPath, '--secrets-output', secretsPath], {
			CLOUDFLARE_D1_DATABASE_ID: 'database-id-from-github',
			LEDGER_TIMEZONE: 'Asia/Shanghai',
			LEDGER_PASSWORD: 'owner password',
			TURNSTILE_SECRET_KEY: 'turnstile-secret',
			LEDGER_API_KEY: 'shortcut-api-key',
		});
		assert.equal(result.status, 0, result.stderr);

		const secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
		assert.deepEqual(secrets, {
			LEDGER_PASSWORD: 'owner password',
			TURNSTILE_SECRET_KEY: 'turnstile-secret',
			LEDGER_API_KEY: 'shortcut-api-key',
		});
	} finally {
		fs.rmSync(outputDirectory, { recursive: true, force: true });
	}
});

test('production preparation rejects missing required Worker secrets', () => {
	const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ledeger-production-config-'));
	const outputPath = path.join(outputDirectory, 'wrangler.production.jsonc');
	const secretsPath = path.join(outputDirectory, 'production-secrets.json');

	try {
		const result = runNode('scripts/prepare-production-config.mjs', ['--output', outputPath, '--secrets-output', secretsPath], {
			CLOUDFLARE_D1_DATABASE_ID: 'database-id-from-github',
			LEDGER_TIMEZONE: 'Asia/Shanghai',
			LEDGER_PASSWORD: '',
			TURNSTILE_SECRET_KEY: 'turnstile-secret',
		});

		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /LEDGER_PASSWORD/);
		assert.equal(fs.existsSync(outputPath), false);
		assert.equal(fs.existsSync(secretsPath), false);
	} finally {
		fs.rmSync(outputDirectory, { recursive: true, force: true });
	}
});
