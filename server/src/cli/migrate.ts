import { createKnexInstance } from '../db/knexConfig.js';

async function main(): Promise<void> {
  const db = createKnexInstance();
  try {
    console.log('[migrate] Running Knex migrations against MySQL...');
    const [batchNo, log] = await db.migrate.latest();
    if (log.length === 0) {
      console.log(`[migrate] Schema already up to date (batch ${batchNo}).`);
    } else {
      console.log(`[migrate] Batch ${batchNo} applied ${log.length} migration(s): ${log.join(', ')}`);
    }
  } finally {
    await db.destroy();
  }
}

main().catch((err: unknown) => {
  console.error('[migrate] Migration failed:', err);
  process.exit(1);
});
