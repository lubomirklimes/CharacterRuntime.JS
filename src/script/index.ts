// CharacterScript hosting on CharacterRuntime (CharacterScript.md §9.3, §10): the script host the application advances instead of the
// agent host, script instances and executions, host objects and resources. The portable language core (parsing, validation, the
// interpreter) is re-exported with it.

export * from '../basic/index.js';

export { ScriptHost } from './script-host.js';
export { ScriptHostInstance, ScriptHostExecution, ScriptExecutionContext } from './script-host-instance.js';
export { ScriptHostObject, ScriptHostCall, type ScriptHostMethod } from './script-host-object.js';
export {
  ScriptBindings, ScriptResource, ScriptCreateResult, ScriptStartResult, ScriptExecutionError, ScriptExecutionResult,
  type ScriptResolver, type ScriptInstanceOptions, type ScriptExecutionState, type ScriptCallFrame, type ScriptEventSource,
  type ScriptEventType, type ScriptEvent, type ScriptTraceItem, type ScriptAdvanceResult, type ScriptRaisedEvent,
  type ScriptCharacterEvent, type ScriptDebugVariable, type ScriptDebugFrame, type ScriptSuspendReason, type ScriptVariableCategory,
  type ScriptObjectKind, type ScriptArrayInfo, type ScriptContextKind,
  type ScriptContextState, type ScriptContextWait, type ScriptParallelInfo,
} from './script-host-types.js';
export {
  ScriptHostMisuseError, ScriptCreateError, ScriptStartError, ScriptHostCallError, ScriptResourceError, ScriptHostFault,
  type ScriptHostMisuseKind,
} from './script-host-errors.js';
