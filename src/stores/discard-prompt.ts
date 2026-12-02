import { create } from "zustand";

/**
 * The "Discard unsaved changes?" prompt, shown when unsaved work could not
 * be written before a sign-out or account switch. Only one is open at a
 * time. The prompt component resolves it.
 */
interface DiscardPromptState {
  answer: ((discard: boolean) => void) | null;
}

export const useDiscardPrompt = create<DiscardPromptState>(() => ({ answer: null }));

/** True when the person chose to discard; false when they cancelled. */
export function askDiscard(): Promise<boolean> {
  // Cancel any open prompt so only the newest one is shown.
  useDiscardPrompt.getState().answer?.(false);
  return new Promise<boolean>((resolve) => {
    useDiscardPrompt.setState({
      answer: (discard) => {
        useDiscardPrompt.setState({ answer: null });
        resolve(discard);
      },
    });
  });
}
