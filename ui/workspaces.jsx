import { createRoot } from 'react-dom/client';
import { WorkspaceHeader } from '@from-trees/ui';
import { Workspace } from './workspace.jsx';
import { Repositories } from './repositories.jsx';
import { Tasks } from './tasks.jsx';

function Operations() {
  return <Workspace page="operations">
    <WorkspaceHeader title="Operations" label="Operations" level={1} />
  </Workspace>;
}

const root = document.getElementById('workspace');
const Page = { operations: Operations, tasks: Tasks, repositories: Repositories }[root.dataset.page];
createRoot(root).render(<Page />);
