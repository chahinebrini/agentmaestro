import { describe, it, expect } from 'vitest';
import { runInNewContext } from 'node:vm';
import { renderBoardHtml } from '../src/server/board/index.js';
import { launchJs } from '../src/server/board/launch.js';
import { LaunchSchema } from '../src/core/schema.js';

const launch = { label: 'Product <live>', at: '2026-10-15T00:00:00+02:00' };
function clock(remaining: number) {
  const nodes: Record<string, any> = {};
  const classes: Record<string, boolean> = {};
  const banner = { dataset: { target: String(Date.parse(launch.at)) }, classList: { toggle: (key: string, value: boolean) => classes[key] = value }, querySelector: (key: string) => nodes[key] ??= {} };
  let tick = () => {}; let cleared = false;
  let now = Date.parse(launch.at) - remaining;
  runInNewContext(launchJs(), { document: { getElementById: () => banner }, Date: { now: () => now }, setInterval: (fn: () => void) => { tick = fn; return 1; }, clearInterval: () => { cleared = true; } });
  return { nodes, classes, get cleared() { return cleared; }, advance: (ms: number) => { now += ms; tick(); } };
}
describe('launch countdown', () => {
  it('renders only when configured and precedes KPIs; escapes labels', () => {
    expect(renderBoardHtml()).not.toContain('id="launch-countdown"');
    const html = renderBoardHtml('demo', launch);
    expect(html).toContain('Product &lt;live&gt;');
    expect(html.indexOf('id="launch-countdown"')).toBeLessThan(html.indexOf('class="b2-kpis"'));
    expect(html).toContain(String(Date.parse(launch.at)));
  });
  it('requires an explicit timezone and valid timestamp', () => {
    expect(LaunchSchema.safeParse(launch).success).toBe(true);
    expect(LaunchSchema.safeParse({ ...launch, at: '2026-10-15T00:00:00' }).success).toBe(false);
    expect(LaunchSchema.safeParse({ ...launch, at: 'invalid' }).success).toBe(false);
  });
  it('ticks from wall time and switches urgency at three days', () => {
    const c = clock(3 * 86400000 + 1000);
    expect(c.classes['is-urgent']).toBe(false);
    c.advance(1000);
    expect(c.classes['is-urgent']).toBe(true);
    expect(c.nodes['[data-launch-unit="days"]'].textContent).toBe('03');
    c.advance(1000);
    expect(c.nodes['[data-launch-unit="seconds"]'].textContent).toBe('59');
  });
  it('shows LIVE and stops the timer at or after expiry', () => {
    for (const remaining of [0, -1000]) {
      const c = clock(remaining);
      expect(c.nodes['.b2-launch-clock'].hidden).toBe(true);
      expect(c.nodes['.b2-launch-live'].hidden).toBe(false);
      expect(c.classes['is-urgent']).toBe(false);
      expect(c.cleared).toBe(true);
    }
    const c = clock(1000); c.advance(1000);
    expect(c.classes['is-live']).toBe(true);
  });
});
