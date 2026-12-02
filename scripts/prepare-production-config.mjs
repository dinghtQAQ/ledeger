import fs from 'node:fs';
import path from 'node:path';

function requiredEnvironment(name) {
	const value = process.env[name]?.trim();
	if (!value) {
		console.error(`${name} is required to prepare the production deployment.`);
		process.exit(1);
	}
	return value;
}

function requiredSecret(name) {
	const value = process.env[name];
	if (!value || !value.trim()) {
		console.error(`${name} is required to prepare the production deployment.`);
		process.exit(1);
	}
	return value;
}

const args = process.argv.slice(2);
const outputIndex = args.indexOf('--output');
const outputPath = outputIndex >= 0 && args[outputIndex + 1] ? path.resolve(args[outputIndex + 1]) : path.resolve('wrangler.production.jsonc');
const secretsOutputIndex = args.indexOf('--secrets-output');
const secretsOutputPath = secretsOutputIndex >= 0 && args[secretsOutputIndex + 1] ? path.resolve(args[secretsOutputIndex + 1]) : null;
const templatePath = path.resolve('wrangler.production.example.jsonc');
const config = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
const databaseId = requiredEnvironment('CLOUDFLARE_D1_DATABASE_ID');
const timezone = requiredEnvironment('LEDGER_TIMEZONE');
const secrets = secretsOutputPath
	? {
			LEDGER_PASSWORD: requiredSecret('LEDGER_PASSWORD'),
			TURNSTILE_SECRET_KEY: requiredSecret('TURNSTILE_SECRET_KEY'),
			...(process.env.LEDGER_API_KEY?.trim() ? { LEDGER_API_KEY: process.env.LEDGER_API_KEY } : {}),
		}
	: null;

config.d1_databases[0].database_id = databaseId;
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
