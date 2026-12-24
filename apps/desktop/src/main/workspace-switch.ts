export interface WorkspaceSwitchTransaction<TSelection> {
  readonly restorePrevious: (selection: TSelection) => Promise<void>;
  readonly rollbackSelection: (selection: TSelection) => TSelection;
  readonly selectTarget: () => TSelection;
  readonly startSelected: (selection: TSelection) => Promise<void>;
  readonly stopPrevious: () => void;
}

/**
 * Select before teardown so a catalogue write failure cannot destroy the
 * current runtime. If target startup fails after selection, restore both the
 * durable selection and prior runtime before surfacing the original failure.
 */
export async function commitWorkspaceSwitch<TSelection>(
  transaction: WorkspaceSwitchTransaction<TSelection>,
): Promise<TSelection> {
  const selected = transaction.selectTarget();
  try {
    transaction.stopPrevious();
    await transaction.startSelected(selected);
    return selected;
  } catch (error) {
    const rollback = transaction.rollbackSelection(selected);
    await transaction.restorePrevious(rollback);
    throw error;
  }
}
