// Explicit bundle entry: webpack's module wrapper is not Node's require.main.
import { runEmacsService } from './bridge';
runEmacsService();
