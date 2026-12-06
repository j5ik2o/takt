import type {
  AgentResponse,
  FallbackContext,
  LoopMonitorConfig,
  WorkflowMaxSteps,
  WorkflowState,
  WorkflowStep,
} from '../../models/types.js';
import {
  getAllParallelSubSteps,
  isDynamicParallelSubSteps,
  isNormalOrTeamLeaderWorkflowStep,
} from '../../models/types.js';
import { isDelegatedWorkflowStep, isSystemWorkflowStep, isWorkflowCallStep } from '../step-kind.js';
import type {
  RuntimeStepResolution,
  StepRunResult,
  WorkflowEngineOptions,
  WorkflowStepExecutionEventContext,
} from '../types.js';
import type { WorkflowStepAbortSignalContext } from './step-deadline.js';
import type { PreparedNormalStepExecution } from './StepExecutor.js';
import type { PreparedStepInstruction } from '../instruction/prepared-instruction.js';
import type { WorkflowCallExecutionToken } from './WorkflowCallRunner.js';
import { determineRuleTransition, type WorkflowRuleTransition } from './transitions.js';
import { RuleDetectionExhaustedError } from '../evaluation/RuleDetectionExhaustedError.js';
import { StepJudgmentRateLimitError } from './StepJudgmentRateLimitError.js';
import { reviewerOperationOrigin } from './fallback-operation.js';
import {
  createWorkflowStepCompositeDeadline,
  createWorkflowStepDeadline,
  type WorkflowStepInactivityDeadline,
  type WorkflowStepDeadlineProviderInfo,
  type WorkflowStepExecutionDeadlineContext,
} from './step-deadline.js';
import type { OptionsBuilder } from './OptionsBuilder.js';

interface WorkflowEngineStepCoordinatorDeps {
  persistResults?: () => void;
  /**
   * #292 CI recovery: a reason when this step must stop before its agent or effect starts, otherwise
   * `undefined`. Checked before instruction preparation so no prompt is built for a stopped step.
   */
  ciRecoveryPreflight?: (step: WorkflowStep) => string | undefined;
  /**
   * #292 trial ledger: reserves the fix slot for this run *before* the editable `fix_ci` agent starts. Returns a
   * reason when the slot cannot be persisted, so the agent never starts without a durable reservation.
   */
  ciRecoveryReserveFix?: (step: WorkflowStep) => Promise<string | undefined>;
  /**
   * #292 trial ledger: re-reads the persisted record on a resume and returns a reason when the step may not
   * act because a budget is unconfirmed, exhausted, missing or belongs to another run.
   */
  ciRecoveryLedgerGate?: (step: WorkflowStep) => string | undefined | Promise<string | undefined>;
  beginReportExecution?: (step: WorkflowStep) => string | undefined;
  finishReportExecution?: (id: string, completed: boolean) => void;
  config: {
    steps: WorkflowStep[];
  };
  state: WorkflowState;
  task: string;
  getMaxSteps: () => WorkflowMaxSteps;
  getOptions: () => WorkflowEngineOptions;
  optionsBuilder: OptionsBuilder;
  stepAbortSignalContext?: WorkflowStepAbortSignalContext;
  stepExecutor: {
    runNormalStep: (
      step: WorkflowStep,
      state: WorkflowState,
      task: string,
      maxSteps: WorkflowMaxSteps,
      updateSession: (persona: string, sessionId: string | undefined) => void,
      prebuiltInstruction?: PreparedStepInstruction,
      runtime?: RuntimeStepResolution,
      preparedExecution?: PreparedNormalStepExecution,
      machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
    ) => Promise<StepRunResult>;
    prepareNormalStepExecution: (
      step: WorkflowStep,
      state: WorkflowState,
      task: string,
      maxSteps: WorkflowMaxSteps,
      stepIteration: number,
      runtime?: RuntimeStepResolution,
      machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
    ) => Promise<PreparedNormalStepExecution>;
    prepareInstruction: (
      step: WorkflowStep,
      stepIteration: number,
      state: WorkflowState,
      task: string,
      maxSteps: WorkflowMaxSteps,
      fallbackContext?: FallbackContext,
      transaction?: import('./instruction-build-transaction.js').InstructionBuildTransaction,
      parallelRetry?: { readonly gateFailure?: AgentResponse },
      machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
    ) => PreparedStepInstruction;
    buildPhase1Instruction: (instruction: string, step: WorkflowStep, runtime?: RuntimeStepResolution) => string;
    drainReportFiles: () => Array<{
      step: WorkflowStep;
      filePath: string;
      fileName: string;
      context: WorkflowStepExecutionEventContext;
    }>;
  };
  parallelRunner: {
    runParallelStep: (
      step: WorkflowStep,
      state: WorkflowState,
      task: string,
      maxSteps: WorkflowMaxSteps,
      updateSession: (persona: string, sessionId: string | undefined) => void,
      runtime?: RuntimeStepResolution,
      activeStepIteration?: number,
      executionDeadlineContext?: WorkflowStepExecutionDeadlineContext,
      machineCheckParentEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
    ) => Promise<StepRunResult>;
  };
  arpeggioRunner: {
    runArpeggioStep: (
      step: WorkflowStep,
      state: WorkflowState,
      runtime?: RuntimeStepResolution,
      activeStepIteration?: number,
    ) => Promise<StepRunResult>;
  };
  teamLeaderRunner: {
    runTeamLeaderStep: (
      step: WorkflowStep,
      state: WorkflowState,
      task: string,
      maxSteps: WorkflowMaxSteps,
      updateSession: (persona: string, sessionId: string | undefined) => void,
      runtime?: RuntimeStepResolution,
      activeStepIteration?: number,
      executionDeadlineContext?: WorkflowStepExecutionDeadlineContext,
      machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
    ) => Promise<StepRunResult>;
  };
  systemStepExecutor: {
    run: (
      step: WorkflowStep,
      state: WorkflowState,
      runtime?: RuntimeStepResolution,
    ) => Promise<AgentResponse>;
    takeTerminalAbort?: () => NonNullable<StepRunResult['terminalAbort']> | undefined;
  };
  loopMonitorJudgeRunner: {
    run: (
      monitor: LoopMonitorConfig,
      cycleCount: number,
      triggeringStep: WorkflowStep,
      triggeringRuntime: RuntimeStepResolution | undefined,
      fallbackNextStep: string,
    ) => Promise<string>;
  };
  workflowCallRunner: {
    run: (
      step: WorkflowStep & { call: string },
      execution: WorkflowCallExecutionToken,
      runtime?: RuntimeStepResolution,
    ) => Promise<StepRunResult>;
    resolveRuntime: (step: WorkflowStep & { call: string }) => RuntimeStepResolution;
  };
  updatePersonaSession: (persona: string, sessionId: string | undefined) => void;
  emitReport: (
    step: WorkflowStep,
    filePath: string,
    fileName: string,
    context: WorkflowStepExecutionEventContext,
  ) => void;
  recordParticipation: (
    step: WorkflowStep,
    reportNames: readonly string[],
    parallelParentStepName?: string,
  ) => void;
}

export class WorkflowEngineStepCoordinator {
  private readonly stepDeadlines = new Map<string, WorkflowStepInactivityDeadline>();

  constructor(private readonly deps: WorkflowEngineStepCoordinatorDeps) {}

  beginStepDeadline(
    step: WorkflowStep,
    runtime: RuntimeStepResolution | undefined,
    stepIteration: number,
  ): WorkflowStepInactivityDeadline {
    const providerInfos = this.resolveStepDeadlineProviderInfos(step, runtime);
    return this.getOrCreateStepDeadline(
      step,
      stepIteration,
      'step',
      () => createWorkflowStepCompositeDeadline(providerInfos, this.deps.getOptions().abortSignal),
    );
  }

  refreshStepDeadline(
    step: WorkflowStep,
    runtime: RuntimeStepResolution | undefined,
    stepIteration: number,
  ): WorkflowStepInactivityDeadline {
    const key = this.stepDeadlineKey(step, stepIteration, 'step');
    const existing = this.stepDeadlines.get(key);
    if (existing === undefined) {
      throw new Error(`Step deadline for "${step.name}" occurrence ${stepIteration} is not active`);
    }
    existing.dispose();
    const providerInfos = this.resolveStepDeadlineProviderInfos(step, runtime);
    const deadline = createWorkflowStepCompositeDeadline(
      providerInfos,
      this.deps.getOptions().abortSignal,
    );
    this.stepDeadlines.set(key, deadline);
    return deadline;
  }

  beginExecutionUnitDeadline(
    step: WorkflowStep,
    stepIteration: number,
    executionUnitKey: string,
    providerInfo: WorkflowStepDeadlineProviderInfo,
  ): WorkflowStepInactivityDeadline {
    return this.getOrCreateStepDeadline(
      step,
      stepIteration,
      executionUnitKey,
      () => createWorkflowStepDeadline(
        providerInfo.provider,
        providerInfo.providerOptions,
        this.deps.getOptions().abortSignal,
      ),
    );
  }

  disposeStepDeadline(step: WorkflowStep, stepIteration: number): void {
    const occurrencePrefix = this.stepDeadlineOccurrencePrefix(step, stepIteration);
    let disposed = false;
    for (const [activeKey, activeDeadline] of this.stepDeadlines) {
      if (activeKey.startsWith(occurrencePrefix)) {
        activeDeadline.dispose();
        this.stepDeadlines.delete(activeKey);
        disposed = true;
      }
    }
    if (disposed) return;

    // A delegated runner can roll back its iteration counter before returning
    // a terminal result. There is still only one active occurrence, so clean
    // that step's deadline by name when the exact counter is no longer visible.
    const stepPrefix = this.stepDeadlineStepPrefix(step);
    for (const [activeKey, activeDeadline] of this.stepDeadlines) {
      if (activeKey.startsWith(stepPrefix)) {
        activeDeadline.dispose();
        this.stepDeadlines.delete(activeKey);
      }
    }
  }

  disposeAllStepDeadlines(): void {
    for (const deadline of this.stepDeadlines.values()) {
      deadline.dispose();
    }
    this.stepDeadlines.clear();
  }

  private stepDeadlineStepPrefix(step: WorkflowStep): string {
    return `${step.name}\u0000`;
  }

  private stepDeadlineOccurrencePrefix(step: WorkflowStep, stepIteration: number): string {
    return `${this.stepDeadlineStepPrefix(step)}${stepIteration}\u0000`;
  }

  private stepDeadlineKey(
    step: WorkflowStep,
    stepIteration: number,
    executionUnitKey: string,
  ): string {
    return `${this.stepDeadlineOccurrencePrefix(step, stepIteration)}${executionUnitKey}`;
  }

  private getOrCreateStepDeadline(
    step: WorkflowStep,
    stepIteration: number,
    executionUnitKey: string,
    create: () => WorkflowStepInactivityDeadline,
  ): WorkflowStepInactivityDeadline {
    const key = this.stepDeadlineKey(step, stepIteration, executionUnitKey);
    const existing = this.stepDeadlines.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const occurrencePrefix = this.stepDeadlineOccurrencePrefix(step, stepIteration);
    for (const [activeKey, deadline] of this.stepDeadlines) {
      if (!activeKey.startsWith(occurrencePrefix)) {
        deadline.dispose();
        this.stepDeadlines.delete(activeKey);
      }
    }

    const deadline = create();
    this.stepDeadlines.set(key, deadline);
    return deadline;
  }

  private createExecutionDeadlineContext(
    step: WorkflowStep,
    stepIteration: number | undefined,
  ): WorkflowStepExecutionDeadlineContext | undefined {
    if (stepIteration === undefined) {
      return undefined;
    }
    return {
      begin: (executionUnitKey, providerInfo) => this.beginExecutionUnitDeadline(
        step,
        stepIteration,
        executionUnitKey,
        providerInfo,
      ),
      finish: (executionUnitKey) => {
        const key = this.stepDeadlineKey(step, stepIteration, executionUnitKey);
        this.stepDeadlines.get(key)?.dispose();
        this.stepDeadlines.delete(key);
      },
      runWith: <T>(deadline: WorkflowStepInactivityDeadline, operation: () => Promise<T>): Promise<T> => {
        if (this.deps.stepAbortSignalContext === undefined) {
          return operation();
        }
        return this.deps.stepAbortSignalContext.runWith(deadline, operation);
      },
    };
  }

  private resolveStepDeadlineProviderInfos(
    step: WorkflowStep,
    runtime: RuntimeStepResolution | undefined,
  ): WorkflowStepDeadlineProviderInfo[] {
    const providerInfos = [this.deps.optionsBuilder.resolveStepProviderModel(step, runtime)];

    if (isNormalOrTeamLeaderWorkflowStep(step) && step.dynamicFacets !== undefined) {
      const selectorProvider = this.deps.getOptions().selectorProvider;
      if (selectorProvider !== undefined) {
        providerInfos.push(selectorProvider);
      }
    }

    return providerInfos;
  }

  getStep(name: string): WorkflowStep {
    const step = this.deps.config.steps.find((candidate) => candidate.name === name);
    if (!step) {
      throw new Error(`Unknown step: ${name}`);
    }
    return step;
  }

  resolveRuntimeForStep(step: WorkflowStep): RuntimeStepResolution | undefined {
    if (isWorkflowCallStep(step)) {
      return this.deps.workflowCallRunner.resolveRuntime(step);
    }
    return undefined;
  }

  async runStep(
    step: WorkflowStep,
    prebuiltInstruction?: PreparedStepInstruction,
    runtime?: RuntimeStepResolution,
    stepIteration?: number,
    preparedExecution?: PreparedNormalStepExecution,
    workflowCallExecution?: WorkflowCallExecutionToken,
    machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
  ): Promise<StepRunResult> {
    const updateSession = this.deps.updatePersonaSession;
    const ciRecoveryStop = this.deps.ciRecoveryPreflight?.(step)
      ?? await this.deps.ciRecoveryLedgerGate?.(step)
      ?? await this.deps.ciRecoveryReserveFix?.(step);
    if (ciRecoveryStop !== undefined) {
      // An agent step stopped here never receives a prompt; a system step never runs its effect.
      const response: AgentResponse = {
        persona: step.persona ?? step.name,
        status: 'done',
        content: ciRecoveryStop,
        timestamp: new Date(),
      };
      this.deps.state.stepOutputs.set(step.name, response);
      this.deps.state.lastOutput = response;
      return { response, instruction: '', terminalAbort: { kind: 'step_error', reason: ciRecoveryStop } };
    }
    const executionDeadlineContext = this.createExecutionDeadlineContext(step, stepIteration);
    let result: StepRunResult;
    const reportExecution = this.deps.beginReportExecution?.(step);
    let completed = false;
    try {
      if (step.parallel && getAllParallelSubSteps(step.parallel).length > 0) {
        result = await this.deps.parallelRunner.runParallelStep(
          step,
          this.deps.state,
          this.deps.task,
          this.deps.getMaxSteps(),
          updateSession,
          runtime,
          stepIteration,
          executionDeadlineContext,
          machineCheckEntry,
        );
      } else if (step.arpeggio) {
        result = await this.deps.arpeggioRunner.runArpeggioStep(
          step,
          this.deps.state,
          runtime,
          stepIteration,
        );
      } else if (step.teamLeader) {
        result = await this.deps.teamLeaderRunner.runTeamLeaderStep(
          step,
          this.deps.state,
          this.deps.task,
          this.deps.getMaxSteps(),
          updateSession,
          runtime,
          stepIteration,
          executionDeadlineContext,
          machineCheckEntry,
        );
      } else if (isSystemWorkflowStep(step)) {
        const response = await this.deps.systemStepExecutor.run(step, this.deps.state, runtime);
        const terminalAbort = this.deps.systemStepExecutor.takeTerminalAbort?.();
        result = {
          response,
          instruction: '',
          ...(terminalAbort === undefined ? {} : { terminalAbort }),
        };
      } else if (isWorkflowCallStep(step)) {
        if (workflowCallExecution === undefined) {
          throw new Error(`workflow_call step "${step.name}" execution was not activated`);
        }
        result = await this.deps.workflowCallRunner.run(step, workflowCallExecution, runtime);
      } else {
        try {
          result = await this.deps.stepExecutor.runNormalStep(
            step,
            this.deps.state,
            this.deps.task,
            this.deps.getMaxSteps(),
            updateSession,
            prebuiltInstruction,
            runtime,
            preparedExecution,
            machineCheckEntry,
          );
        } catch (error) {
          if (!(error instanceof StepJudgmentRateLimitError)) {
            throw error;
          }
          result = this.judgmentRateLimitResult(step, error);
        }
      }

      const reports = this.deps.stepExecutor.drainReportFiles();
      for (const { step: reportedStep, filePath, fileName, context } of reports) {
        this.deps.emitReport(reportedStep, filePath, fileName, context);
      }
      const reportedSteps = new Set<WorkflowStep>([
        step,
        ...reports.map(({ step: reportedStep }) => reportedStep),
        ...(step.parallel !== undefined && !isDynamicParallelSubSteps(step.parallel)
          ? getAllParallelSubSteps(step.parallel)
          : []),
      ]);
      for (const participatedStep of reportedSteps) {
        const parallelParentStepName = step.parallel !== undefined
          && getAllParallelSubSteps(step.parallel).some((subStep) => subStep === participatedStep)
          ? step.name
          : undefined;
        this.deps.recordParticipation(
          participatedStep,
          reports
            .filter((report) => report.step === participatedStep)
            .map((report) => report.fileName),
          parallelParentStepName,
        );
      }
      completed = result.response.status === 'done'
        && result.response.beforeReportGateFailed !== true
        && result.response.parallelBeforeReportGateFailures === undefined;
      return result;
    } finally {
      this.deps.persistResults?.();
      if (reportExecution !== undefined) this.deps.finishReportExecution?.(reportExecution, completed);
    }
  }

  /**
   * A normal step whose own Phase 3 hit a rate limit takes the same path as a rate limited Phase 1
   * or Phase 2: the run loop retries the step on an untried fallback provider, or stops.
   */
  private judgmentRateLimitResult(step: WorkflowStep, error: StepJudgmentRateLimitError): StepRunResult {
    const response = error.limitedResponse();
    this.deps.state.stepOutputs.set(step.name, response);
    this.deps.state.lastOutput = response;
    return {
      response,
      instruction: error.attempt.instruction,
      providerInfo: error.attempt.providerInfo,
      terminalOperation: {
        origin: reviewerOperationOrigin(step.name),
        providerInfo: { provider: error.provider, model: error.model },
      },
      judgmentRateLimited: true,
    };
  }

  resolveNextStepFromDone(step: WorkflowStep, response: AgentResponse): string {
    const transition = this.resolveTransitionFromDone(step, response);
    if (transition.nextStep) {
      return transition.nextStep;
    }
    throw new Error(`Step "${step.name}" resolved to a return transition where a next step is required`);
  }

  resolveTransitionFromDone(step: WorkflowStep, response: AgentResponse): WorkflowRuleTransition {
    if (response.status !== 'done') {
      throw new Error(`Unhandled response status: ${response.status}`);
    }
    if (response.systemWaitTimeout && step.kind === 'system' && step.wait) {
      return { nextStep: step.wait.onTimeout, commandGates: 'skip' };
    }
    if (response.matchedRuleIndex != null && step.rules) {
      const transition = determineRuleTransition(step, response.matchedRuleIndex);
      if (transition && (transition.nextStep || transition.returnValue || transition.requiresUserInput)) {
        return transition;
      }
    }
    throw new RuleDetectionExhaustedError(step.name);
  }

  prepareInstruction(
    step: WorkflowStep,
    stepIteration: number,
    fallbackContext?: FallbackContext,
    machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
  ): PreparedStepInstruction {
    // A step that stops before it starts must not build a prompt; `runStep` records the stop first.
    if (this.deps.ciRecoveryPreflight?.(step) !== undefined) {
      return { text: '', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } };
    }
    return this.deps.stepExecutor.prepareInstruction(
      step,
      stepIteration,
      this.deps.state,
      this.deps.task,
      this.deps.getMaxSteps(),
      fallbackContext,
      undefined,
      undefined,
      machineCheckEntry,
    );
  }

  async prepareNormalStepExecution(
    step: WorkflowStep,
    stepIteration: number,
    runtime?: RuntimeStepResolution,
    machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
  ): Promise<PreparedNormalStepExecution | undefined> {
    if (
      isDelegatedWorkflowStep(step)
      || isSystemWorkflowStep(step)
      || isWorkflowCallStep(step)
      // A step that stops before it starts needs no prepared instruction; `runStep` records the stop.
      || this.deps.ciRecoveryPreflight?.(step) !== undefined
    ) {
      return undefined;
    }
    return this.deps.stepExecutor.prepareNormalStepExecution(
      step,
      this.deps.state,
      this.deps.task,
      this.deps.getMaxSteps(),
      stepIteration,
      runtime,
      machineCheckEntry,
    );
  }

  buildPhase1Instruction(step: WorkflowStep, instruction: string, runtime?: RuntimeStepResolution): string {
    return this.deps.stepExecutor.buildPhase1Instruction(instruction, step, runtime);
  }

  runLoopMonitorJudge(
    monitor: LoopMonitorConfig,
    cycleCount: number,
    triggeringStep: WorkflowStep,
    triggeringRuntime: RuntimeStepResolution | undefined,
    fallbackNextStep: string,
  ): Promise<string> {
    return this.deps.loopMonitorJudgeRunner.run(monitor, cycleCount, triggeringStep, triggeringRuntime, fallbackNextStep);
  }
}
