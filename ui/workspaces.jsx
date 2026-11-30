import { useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { WorkspaceHeader } from '@from-trees/ui';
import { Workspace } from './workspace.jsx';
import { Repositories } from './repositories.jsx';
import { Tasks } from './tasks.jsx';

function Operations() {
  const host = useRef(null);
  useLayoutEffect(() => {
    // Keep the established operations controller and its event listeners
    // attached while moving its server-rendered content into the shared shell.
    const content = document.getElementById('operations-content');
    host.current.append(content);
    content.hidden = false;
  }, []);
  return <Workspace page="operations">
    <WorkspaceHeader title="Operations" label="Operations" level={1} />
    <div ref={host} />
  </Workspace>;
}

const root = document.getElementById('workspace');
const Page = { operations: Operations, tasks: Tasks, repositories: Repositories }[root.dataset.page];
createRoot(root).render(<Page />);
