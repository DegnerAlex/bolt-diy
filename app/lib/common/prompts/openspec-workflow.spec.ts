import { describe, expect, it } from 'vitest';

import { OPENSPEC_WORKFLOW_SECTION } from './openspec-workflow';

describe('OPENSPEC_WORKFLOW_SECTION', () => {
  it('documents the change-folder layout with all tracked artifacts', () => {
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('proposal.md');
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('tasks.md');
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('design.md');
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('openspec/project.md');
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('changes/archive/');
  });

  it('uses the upstream delta-spec headers and requirement format', () => {
    // The exact headers upstream `openspec validate` parses.
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('## ADDED Requirements');
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('## MODIFIED Requirements');
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('## REMOVED Requirements');

    // Scenarios MUST use exactly four hashtags for strict validation.
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('#### Scenario:');

    // New capabilities need a Purpose section (archive copies it).
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('## Purpose');

    // REMOVED deltas carry Reason and Migration.
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('**Reason**');
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('**Migration**');
  });

  it('includes the triage rule so trivial requests skip the ceremony', () => {
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('TRIVIAL');
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('NON-TRIVIAL');
    expect(OPENSPEC_WORKFLOW_SECTION).toContain('before writing implementation code');
  });
});
