// Type definitions for vscode module
// This is a minimal declaration to work with TypeScript 3.3.1

declare module 'vscode' {
    export interface ExtensionContext {
        subscriptions: { dispose(): any }[];
        globalState: any;
        workspaceState: any;
    }

    export interface QuickPickItem {
        label: string;
        description?: string;
        detail?: string;
    }

    export namespace window {
        export function showWarningMessage(message: string): void;
        export function showErrorMessage(message: string): void;
        export function showInformationMessage(message: string): void;
        export function setStatusBarMessage(text: string): void;
        export function showQuickPick<T extends QuickPickItem>(items: T[] | Thenable<T[]>, options?: { placeHolder?: string }): Thenable<T | undefined>;
    }

    export interface ConfigurationChangeEvent {
        affectsConfiguration(section: string): boolean;
    }

    export namespace workspace {
        export interface Configuration {
            get<T>(key: string, defaultValue?: T): T;
            update(key: string, value: any, target?: boolean): Thenable<void>;
        }
        export function getConfiguration(section?: string, scope?: any): Configuration;
        export function onDidChangeConfiguration(listener: (e: ConfigurationChangeEvent) => any): { dispose(): any };
    }

    export namespace commands {
        export interface Command {
            command: string;
            title: string;
        }
        export function registerCommand(command: string, callback: (...args: any[]) => any): { dispose(): any };
    }
}

