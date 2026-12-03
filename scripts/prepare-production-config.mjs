import fs from 'node:fs';
import path from 'node:path';

function requiredValue(name) {
	const value = process.env[name]?.trim();
	if (!value) {
		console.error(`${name} is required to prepare the production deployment.`);
		process.exit(1);
	}
	return value;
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
const templatePath = path.resolve('wrangler.production.example.jsonc');
const config = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
const databaseId = requiredValue('CLOUDFLARE_D1_DATABASE_ID');
const timezone = requiredValue('LEDGER_TIMEZONE');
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
