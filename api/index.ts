import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Express } from 'express';
import { createApiApp } from '../server/app.ts';

let cachedApp: Express | null = null;

function getApp(): Express {
  if (!cachedApp) {
    cachedApp = createApiApp();
  }
  return cachedApp;
}

function normalizeVercelApiUrl(rawUrl: string | undefined): string {
  const urlObj = new URL(rawUrl || '/api', 'http://localhost');
  const rewrittenPath = urlObj.searchParams.get('__api_path');
  if (rewrittenPath !== null) {
    urlObj.searchParams.delete('__api_path');
    const cleanSubPath = rewrittenPath.replace(/^\/+/, '');
    if (urlObj.pathname === '/api' || urlObj.pathname === '/api/index') {
      urlObj.pathname = cleanSubPath ? `/api/${cleanSubPath}` : '/api';
    }
  }
  return `${urlObj.pathname}${urlObj.search}`;
}

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  try {
    req.url = normalizeVercelApiUrl(req.url);
    const app = getApp();
    app(req, res);
  } catch (err) {
    console.error('Erro na inicialização da API:', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(
      JSON.stringify({
        error: 'Falha interna ao inicializar o serviço da API.',
      })
    );
  }
}
