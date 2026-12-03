let promptsModulePromise: Promise<typeof import("@inquirer/prompts")> | null =
  null;

/**
 * Load `@inquirer/prompts` on demand so non-interactive commands (`--version`,
 * `--help`, `sync`, `status`, `daemon`) do not pay its startup import cost.
 */
function loadPrompts(): Promise<typeof import("@inquirer/prompts")> {
  if (!promptsModulePromise) {
    promptsModulePromise = import("@inquirer/prompts").catch((error) => {
      promptsModulePromise = null;
      throw error;
    });
  }
  return promptsModulePromise;
}

type Choice<T> = {
  value: T;
  name?: string;
  description?: string;
  disabled?: boolean;
};

export function isInteractiveTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function promptConfirm(options: {
  message: string;
  defaultValue?: boolean;
}): Promise<boolean> {
  const { confirm } = await loadPrompts();
  return confirm({
    message: options.message,
    default: options.defaultValue,
  });
}

export async function promptText(options: {
  message: string;
  defaultValue?: string;
  validate?: (value: string) => boolean | string;
}): Promise<string> {
  const { input } = await loadPrompts();
  return input({
    message: options.message,
    default: options.defaultValue,
    validate: options.validate,
  });
}

export async function promptPassword(options: {
  message: string;
  mask?: string;
  validate?: (value: string) => boolean | string;
}): Promise<string> {
  const { password } = await loadPrompts();
  return password({
    message: options.message,
    mask: options.mask ?? "*",
    validate: options.validate,
  });
}

export async function promptSelect<T>(options: {
  message: string;
  choices: ReadonlyArray<Choice<T>>;
}): Promise<T> {
  const { select } = await loadPrompts();
  return select({
    message: options.message,
    choices: [...options.choices],
    pageSize: Math.min(Math.max(options.choices.length, 6), 10),
  });
}
