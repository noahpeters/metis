import { Dashboard } from './dashboard.jsx';
import { createRoot } from 'react-dom/client';
import { Repositories } from './repositories.jsx';
import { Tasks } from './tasks.jsx';

const root = document.getElementById('workspace');
const Page = { dashboard: Dashboard, operations: () => <Tasks page="operations" />, tasks: Tasks, repositories: Repositories }[root.dataset.page];
createRoot(root).render(<Page />);
