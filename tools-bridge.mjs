/**
 * 兼容适配层 —— 已并入统一工具协议 protocol.mjs。
 *
 * 保留此文件只是为了兼容历史 import；所有能力均 re-export 自协议。
 * 请勿在此文件新增任何工具定义，改 protocol.mjs。
 */
export {
  TOOLS,
  PROTOCOL_VERSION,
  invokeTool,
  listTools,
  checkProtocol,
  schemaShape,
} from './protocol.mjs';
