import { describe, expect, it } from 'vitest';
import { composeSessionSummary } from './summary';

describe('composeSessionSummary', () => {
  it('appends the exchange digest to the previous summary', () => {
    const summary = composeSessionSummary('Project: React landing page', 'Add a footer', 'Done.');

    expect(summary).toContain('Project: React landing page');
    expect(summary).toContain('User: Add a footer');
    expect(summary).toContain('Assistant: Done.');
  });

  it('truncates oversized exchange texts', () => {
    const summary = composeSessionSummary(undefined, 'x'.repeat(5000), 'y'.repeat(5000));

    expect(summary).not.toContain('x'.repeat(2100));
    expect(summary.length).toBeLessThan(5000);
  });

  it('keeps the newest side when the summary overflows the cap', () => {
    let summary: string | undefined;

    for (let index = 0; index < 30; index++) {
      summary = composeSessionSummary(summary, `msg ${index}`.repeat(80), 'ok');
    }

    expect(summary!.length).toBeLessThanOrEqual(24_002);
    expect(summary).toContain('msg 29');
  });
});
