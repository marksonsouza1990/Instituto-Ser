import express, { type Express } from 'express';
import dotenv from 'dotenv';
import { initSchema } from './db.ts';
import { seedDatabaseIfEmpty } from './seed.ts';
import { registerRoutes } from './routes.ts';

dotenv.config();

let initialized = false;

export function ensureDatabaseReady(): void {
  if (initialized) return;
  initSchema();
  seedDatabaseIfEmpty();
  initialized = true;
}

export function createApiApp(): Express {
  ensureDatabaseReady();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));

  registerRoutes(app);

  // Explicit 404 for unmatched API paths
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Rota da API não encontrada.' });
  });

  return app;
}
