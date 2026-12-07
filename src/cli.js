#!/usr/bin/env node
/**
 * `dshx` AI-native CLI executable entrypoint.
 * 仓库内位于 src/cli.js，打包后摊平到核心根目录 cli.js；所有相对导入均指向同层 ./cli/*，两套布局零差异。
 */
import { executeCli } from './cli/runner.js'

const { exitCode, stdout } = await executeCli(process.argv.slice(2))
process.stdout.write(stdout)
process.exitCode = exitCode
