import fs from 'node:fs';
import path from 'node:path';

function requiredValue(name, { preserveWhitespace = false } = {}) {
	const value = process.env[name];
	if (!value || !value.trim()) {
		console.error(`${name} is required to prepare the production deployment.`);
		process.exit(1);
	}
	return preserveWhitespace ? value : value.trim();
}

function readOption(args, name) {
	const index = args.indexOf(name);
	if (index < 0) return null;
	const value = args[index + 1];
	if (!value || value.startsWith('--')) {
		console.error(`${name} requires a value.`);
		process.exit(1);
	}
	return value;
}

const args = process.argv.slice(2);
const outputPath = path.resolve(readOption(args, '--output') ?? 'wrangler.production.jsonc');
const secretsOption = readOption(args, '--secrets-output');
const secretsOutputPath = secretsOption ? path.resolve(secretsOption) : null;
const templatePath = path.resolve('wrangler.production.example.jsonc');
const config = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
const databaseId = requiredValue('CLOUDFLARE_D1_DATABASE_ID');
const timezone = requiredValue('LEDGER_TIMEZONE');
const apiKey = process.env.LEDGER_API_KEY;
const secrets = secretsOutputPath
	? {
			LEDGER_PASSWORD: requiredValue('LEDGER_PASSWORD', { preserveWhitespace: true }),
			TURNSTILE_SECRET_KEY: requiredValue('TURNSTILE_SECRET_KEY', { preserveWhitespace: true }),
			...(apiKey?.trim() ? { LEDGER_API_KEY: apiKey } : {}),
		}
	: null;
const database = config.d1_databases?.find((binding) => binding.binding === 'DB' && binding.database_name === 'ledeger-db');
if (!database) {
	console.error('The production config template must include the D1 binding DB for ledeger-db.');
	process.exit(1);
}

database.database_id = databaseId;
config.vars = {
	...config.vars,
	LEDGER_TIMEZONE: timezone,
};

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
console.log(`Production Wrangler config written to ${outputPath}.`);

if (secretsOutputPath && secrets) {
	fs.mkdirSync(path.dirname(secretsOutputPath), { recursive: true });
	fs.writeFileSync(secretsOutputPath, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
	console.log(`Production Worker secrets written to ${secretsOutputPath}.`);
}
