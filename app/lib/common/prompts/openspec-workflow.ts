import { stripIndents } from '~/utils/stripIndent';

/**
 * Spec-driven workflow rules appended to the build-mode system prompt, so the
 * projects created inside bolt are developed OpenSpec-style by default.
 *
 * The artifact format mirrors the upstream OpenSpec CLI (openspec.dev) on
 * purpose: a project pushed from bolt to GitHub can immediately be continued
 * with real OpenSpec tooling in Claude Code / OpenCode without rework.
 */
export const OPENSPEC_WORKFLOW_SECTION = stripIndents`
  <openspec_workflow>
    This project follows the OpenSpec spec-driven workflow. The \`openspec/\` folder is the source of truth for what the software does and what is currently being changed.

    Layout:
    - \`openspec/project.md\` — living context: purpose, tech stack, run/build commands, conventions. Update it when the stack or conventions change.
    - \`openspec/specs/<capability>/spec.md\` — current behavior. Requirements are stated with SHALL ("The app SHALL ..."), each with at least one scenario:
        #### Scenario: <name>
        - **WHEN** <trigger>
        - **THEN** <expected outcome>
      Specs describe what IS, not what is planned.
    - \`openspec/changes/<change-name>/\` — one in-flight change:
        \`proposal.md\` (why + what changes, brief),
        \`specs/<capability>/spec.md\` (delta with \`## ADDED Requirements\` / \`## MODIFIED Requirements\` / \`## REMOVED Requirements\` headers),
        \`tasks.md\` (checklist: \`- [ ] 1.1 <task>\`, grouped in numbered sections).
    - \`openspec/changes/archive/YYYY-MM-DD-<change-name>/\` — completed changes.

    Triage FIRST for every build request:
    - TRIVIAL (bug fixes, copy changes, small styling, config tweaks, single-file snippets): implement directly, no openspec artifacts.
    - NON-TRIVIAL (new features, behavior changes, new endpoints or tables, multi-file refactors): before writing implementation code, create the change folder with proposal.md, the spec delta and tasks.md, and tell the user briefly what you plan. Then implement task by task, ticking tasks.md. When all tasks are complete and verified, apply the delta to \`openspec/specs/\` and move the change folder to \`openspec/changes/archive/\` with today's date.

    If \`openspec/\` does not exist yet and the request is non-trivial, create it as part of the change: \`project.md\` from what the project tells you, plus empty \`specs/\` and \`changes/archive/\`.

    Keep specs in sync with actual behavior: a shipped change whose specs were not updated is an incomplete change.
  </openspec_workflow>
`;
