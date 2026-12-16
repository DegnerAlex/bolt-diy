import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

/*
 * DeployButton mocks:
 * - the connector toggle state (zustand MCP store) drives which deploy
 *   targets appear;
 * - the nanostores connections / workbench / streaming atoms are replaced
 *   with controllable atoms.
 */
const enabledState = vi.hoisted(() => ({
  github: false,
  gitlab: false,
  vercel: false,
  netlify: false,
  supabase: false,
  browserUseCloud: false,
}));

vi.mock('~/lib/stores/mcp', async () => {
  const { create } = await import('zustand');

  const useMCPStore: any = create(() => ({
    isInitialized: true,
    settings: { connectorEnabled: enabledState },
    initialize: vi.fn(async () => {}),
    setConnectorEnabled: vi.fn(),
    checkServersAvailabilities: vi.fn(async () => {}),
  }));

  return { useMCPStore };
});

vi.mock('~/components/deploy/GitHubDeploy.client', () => ({
  useGitHubDeploy: () => ({ handleGitHubDeploy: vi.fn(async () => ({ success: false })) }),
}));
vi.mock('~/components/deploy/GitLabDeploy.client', () => ({
  useGitLabDeploy: () => ({ handleGitLabDeploy: vi.fn(async () => ({ success: false })) }),
}));
vi.mock('~/components/deploy/NetlifyDeploy.client', () => ({
  useNetlifyDeploy: () => ({ handleNetlifyDeploy: vi.fn() }),
}));
vi.mock('~/components/deploy/VercelDeploy.client', () => ({
  useVercelDeploy: () => ({ handleVercelDeploy: vi.fn() }),
}));
vi.mock('~/components/chat/NetlifyDeploymentLink.client', () => ({ NetlifyDeploymentLink: () => null }));
vi.mock('~/components/chat/VercelDeploymentLink.client', () => ({ VercelDeploymentLink: () => null }));
vi.mock('~/components/deploy/GitHubDeploymentDialog', () => ({ GitHubDeploymentDialog: () => null }));
vi.mock('~/components/deploy/GitLabDeploymentDialog', () => ({ GitLabDeploymentDialog: () => null }));

const mocks = vi.hoisted(() => ({ gitlabConnected: undefined as any }));

vi.mock('~/lib/stores/workbench', async () => {
  const { atom } = await import('nanostores');

  return { workbenchStore: { previews: atom([{}]) } };
});
vi.mock('~/lib/stores/streaming', async () => {
  const { atom } = await import('nanostores');

  return { streamingState: atom(false) };
});
vi.mock('~/lib/persistence/useChatHistory', async () => {
  const { atom } = await import('nanostores');

  return { chatMetadata: atom(undefined) };
});
vi.mock('~/lib/stores/netlify', async () => {
  const { atom } = await import('nanostores');

  return { netlifyConnection: atom({ user: null }) };
});
vi.mock('~/lib/stores/vercel', async () => {
  const { atom } = await import('nanostores');

  return { vercelConnection: atom({ user: null }) };
});
vi.mock('~/lib/stores/gitlabConnection', async () => {
  const { atom } = await import('nanostores');

  mocks.gitlabConnected = atom(false);

  return { isGitLabConnected: mocks.gitlabConnected };
});

import { useMCPStore } from '~/lib/stores/mcp';

import { DeployButton } from './DeployButton';

function setConnectors(enabled: Partial<typeof enabledState>) {
  useMCPStore.setState({ settings: { connectorEnabled: { ...enabledState, ...enabled } } } as never);
}

async function openMenu() {
  const user = userEvent.setup();
  const trigger = screen.getByText('Deploy');

  await user.click(trigger);

  return trigger;
}

describe('DeployButton', () => {
  it('is disabled when no deploy connector is enabled', async () => {
    setConnectors({});

    render(<DeployButton />);

    const trigger = await openMenu();

    expect(trigger).toBeDisabled();
  });

  it('shows only the enabled connectors in the menu', async () => {
    setConnectors({ github: true, netlify: true });

    render(<DeployButton />);

    await openMenu();

    expect(screen.getByText('Deploy to GitHub')).toBeInTheDocument();
    // Enabled but not connected: the entry stays, marked as not connected
    expect(screen.getByText('No Netlify Account Connected')).toBeInTheDocument();

    // Disabled connectors are not listed at all (not even as "Not Connected")
    expect(screen.queryByText('Deploy to Vercel')).not.toBeInTheDocument();
    expect(screen.queryByText(/GitLab/)).not.toBeInTheDocument();
    // The placeholder "Coming Soon" entry is gone
    expect(screen.queryByText(/Cloudflare/)).not.toBeInTheDocument();
  });

  it('disables an enabled-but-unconnected connector entry', async () => {
    setConnectors({ netlify: true });

    render(<DeployButton />);

    await openMenu();

    const item = screen.getByText('No Netlify Account Connected').closest('[role="menuitem"]') as HTMLElement;

    expect(item).toHaveAttribute('data-disabled');
  });

  it('still marks an enabled GitHub entry clickable without a connected account', async () => {
    setConnectors({ github: true });

    render(<DeployButton />);

    const trigger = await openMenu();
    const item = screen.getByText('Deploy to GitHub').closest('[role="menuitem"]') as HTMLElement;

    expect(item).not.toHaveAttribute('data-disabled');
    expect(trigger).not.toBeDisabled();
  });
});
