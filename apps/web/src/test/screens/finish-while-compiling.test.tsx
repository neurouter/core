/** P1-22: Finish while another server replica still compiles the preview waits, shows the stages, and retries. */
import { screen } from '@testing-library/react';
import { HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import type { SpecPreview } from '@/contract';
import { createDb } from '@/mocks/db';
import { contractFixtures, problem, type ContractFixtures, type Resolver } from '@/mocks/fixtures';
import { renderRoute } from '@/test/render';

describe('import wizard: Finish while the preview compiles elsewhere', () => {
  it('shows the compile progress instead of an error, then creates the server', async () => {
    const db = createDb({ speed: 0 });
    const base = contractFixtures(db, {});
    const baseOf = (k: string) => base[k] as Resolver;
    let refusals = 0;
    let compilingReads = 0;
    const fixtures: ContractFixtures = {
      // the first Finish lands on a replica that does not run the compile
      'servers.create': async (ctx) => {
        if (refusals === 0) {
          refusals++;
          compilingReads = 2;
          return problem(409, 'conflict', 'Conflict', 'The spec is still compiling', { reason: 'preview_compiling' });
        }
        return baseOf('servers.create')(ctx);
      },
      // two polls see the compile running (normalize), then the preview is ready
      'specs.draft': async (ctx) => {
        const r = (await baseOf('specs.draft')(ctx)) as SpecPreview | Response;
        if (compilingReads <= 0 || r instanceof Response) return r;
        compilingReads--;
        return HttpResponse.json({ ...r, status: 'compiling', stages: r.stages.map((x) => (x.name === 'normalize' ? { ...x, status: 'running', durationMs: null } : x.name === 'generate' ? { ...x, status: 'pending', durationMs: null } : x)) });
      },
    };
    const { user } = await renderRoute('/servers/new', { db, fixtures });
    await user.click(await screen.findByRole('button', { name: /try the sample/i }));
    await user.click(await screen.findByRole('button', { name: 'Next: Tools' }));
    await user.click(await screen.findByRole('button', { name: 'Next: Environment' }));
    await user.click(await screen.findByRole('button', { name: 'Skip for now' }));
    await user.click(await screen.findByRole('button', { name: 'Finish' }));
    const waiting = await screen.findByRole('status', { name: 'The spec is still compiling' });
    expect(waiting).toHaveTextContent('Turning every operation into a tool');
    // created: the wizard moves on to the new server and its connect dialog
    expect(await screen.findByRole('dialog', { name: 'Connect a client' }, { timeout: 8_000 })).toBeInTheDocument();
    expect(refusals).toBe(1);
    expect(screen.queryByText(/Could not create the server/)).toBeNull();
  }, 20_000);
});
