import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { AppDatabase } from '../db/database.js';
import {
  formatClearSessionCookie,
  hasValidRequestSession,
  isHttpsRequest,
  isInsecureLocalMode
} from '../services/http/sessionAuth.js';

export interface DashboardRouteOptions {
  db: AppDatabase;
  publicDir: string;
  managementToken?: string;
  now?: () => number;
}

/**
 * Registers static assets (non-HTML only) and session-gated HTML routes (`/`, `/login`, SPA fallback).
 */
export async function registerDashboardRoutes(fastify: FastifyInstance, opts: DashboardRouteOptions): Promise<void> {
  const { db, publicDir } = opts;
  const managementToken = opts.managementToken !== undefined ? opts.managementToken.trim() : process.env.MANAGEMENT_API_TOKEN?.trim();
  const now = opts.now ?? Date.now;
  const indexPath = path.join(publicDir, 'index.html');
  const loginPath = path.join(publicDir, 'login.html');
  const dashboardScriptPath = path.join(publicDir, 'assets', 'dashboard.js');

  await fastify.register(fastifyStatic, {
    root: publicDir,
    prefix: '/',
    index: false,
    // HTML documents and the dashboard code must pass through the session gate below rather than being served
    // directly as static files (the library checks the normalized request path and the final file path).
    allowedPath: (pathName) => !pathName.toLowerCase().endsWith('.html') && pathName.toLowerCase() !== '/assets/dashboard.js'
  });

  const isAuthedForHtml = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (isInsecureLocalMode(managementToken)) return true;
    const session = hasValidRequestSession(req, db, managementToken, now());
    if (session.valid) return true;
    if (session.rawCookie) {
      reply.header('set-cookie', formatClearSessionCookie(isHttpsRequest(req)));
    }
    return false;
  };

  const sendHtmlFile = async (reply: FastifyReply, filePath: string) => {
    const html = await fs.readFile(filePath, 'utf8');
    return reply.header('cache-control', 'no-store').type('text/html; charset=utf-8').send(html);
  };

  const handleLoginPage = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    if (isAuthedForHtml(req, reply)) {
      return reply.redirect('/', 302);
    }
    return sendHtmlFile(reply, loginPath);
  };

  const handleDashboardPage = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    if (!isAuthedForHtml(req, reply)) {
      return reply.redirect('/login', 302);
    }
    return sendHtmlFile(reply, indexPath);
  };

  // The dashboard application code is served only with a session, like the page that loads it.
  fastify.get('/assets/dashboard.js', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (!isAuthedForHtml(req, reply)) {
      return reply.code(401).type('text/plain; charset=utf-8').send('Unauthorized');
    }
    const script = await fs.readFile(dashboardScriptPath, 'utf8');
    return reply.type('text/javascript; charset=utf-8').send(script);
  });

  fastify.get('/login', handleLoginPage);
  fastify.get('/login.html', handleLoginPage);
  fastify.get('/', handleDashboardPage);
  fastify.get('/index.html', handleDashboardPage);

  fastify.setNotFoundHandler(async (req, reply) => {
    if (req.raw.url && req.raw.url.startsWith('/api')) {
      return reply.code(404).send({ error: 'Endpoint not found' });
    }
    reply.header('cache-control', 'no-store');
    if (!isAuthedForHtml(req, reply)) {
      return reply.redirect('/login', 302);
    }
    return sendHtmlFile(reply, indexPath);
  });
}
