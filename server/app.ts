import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import dotenv from 'dotenv';
import { initSchema } from './db.ts';
import { ensureSessionSecretLoaded } from './auth.ts';
import { seedDatabaseIfEmpty } from './seed.ts';
import { registerRoutes } from './routes.ts';

dotenv.config();

let initPromise: Promise<void> | null = null;

export async function ensureDatabaseReady(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      await initSchema();
      await seedDatabaseIfEmpty();
      await ensureSessionSecretLoaded();
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

export function createApiApp(): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));

  app.use('/api', async (_req: Request, _res: Response, next: NextFunction) => {
    try {
      await ensureDatabaseReady();
      next();
    } catch (err) {
      next(err);
    }
  });

  registerRoutes(app);

  // Explicit 404 for unmatched API paths
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Rota da API não encontrada.' });
  });

  // Centralized JSON error handler for async API routes
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    console.error(`Erro na rota ${req.method} ${req.originalUrl}:`, err);
    res.status(500).json({
      error: 'Erro interno no servidor ao processar a solicitação.',
    });
  });

  return app;
}
