import type { FastifyInstance, FastifyReply } from 'fastify';
import { eventBus } from './events.js';
import type { Config } from '../core/schema.js';
import { TeamError, addAgent, applyTemplate, editAgent, exportTeam, getTeam, importTeam, moveAgent, removeAgent, setDisplayName, setOwnerLabel, viewTeam } from '../core/services/teamService.js';
import { loadConfig } from '../core/config.js';

/** Team API, shared by the CLI and the /team page. Validation lives in teamService. */
export function registerTeamRoutes(app: FastifyInstance, cwd: string): void {
  const write = (reply: FastifyReply, change: () => Config) => {
    try {
      const team = viewTeam(change());
      eventBus.publish({ type: 'team', action: 'updated', id: 'team' });
      return team;
    } catch (err) {
      if (err instanceof TeamError) return reply.status(400).send({ error: err.message });
      throw err;
    }
  };
  const body = (value: unknown): Record<string, any> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {});

  app.get('/team/data', async () => getTeam(cwd));
  app.get('/team/export', async () => ({ text: exportTeam(loadConfig(cwd)) }));

  app.post('/team/agents', async (request, reply) => write(reply, () => addAgent(cwd, body(request.body) as never)));
  app.patch('/team/agents/:name', async (request, reply) =>
    write(reply, () => editAgent(cwd, (request.params as { name: string }).name, body(request.body))));
  app.delete('/team/agents/:name', async (request, reply) =>
    write(reply, () => removeAgent(cwd, (request.params as { name: string }).name, { reassign: (request.query as { reassign?: string }).reassign })));
  app.post('/team/agents/:name/move', async (request, reply) =>
    write(reply, () => moveAgent(cwd, (request.params as { name: string }).name, String(body(request.body).parent ?? ''))));

  app.put('/team/owner', async (request, reply) => write(reply, () => setOwnerLabel(cwd, String(body(request.body).label ?? ''))));
  app.put('/team/display-name', async (request, reply) => write(reply, () => setDisplayName(cwd, String(body(request.body).displayName ?? ''))));
  app.post('/team/template', async (request, reply) => {
    const { name, force, clis } = body(request.body);
    return write(reply, () => applyTemplate(cwd, String(name ?? ''), { force: force === true, clis: body(clis) }));
  });
  app.post('/team/import', async (request, reply) => write(reply, () => importTeam(cwd, String(body(request.body).text ?? ''))));
}
