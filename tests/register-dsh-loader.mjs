import { registerHooks } from 'node:module';
import { resolve } from './dsh-runtime-loader.mjs';

registerHooks({ resolve });
