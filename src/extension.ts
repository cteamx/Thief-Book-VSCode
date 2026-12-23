// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import { commands, ExtensionContext, QuickPickItem, window, workspace } from 'vscode';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as book from './bookUtil';
import { fileNameMd5, getSyncSettings, isSyncEnabled, KosyncClient, partialMd5, ProgressRecord } from './syncUtil';
import {
	downloadOpdsFile,
	fetchOpdsFeed,
	fileNameForAcquisition,
	OpdsAcquisition,
	OpdsEntry,
	OpdsSettings,
} from './opdsUtil';

interface OpdsQuickPickItem extends QuickPickItem {
	kind: 'nav' | 'download' | 'next';
	href?: string;
	entry?: OpdsEntry;
	acquisition?: OpdsAcquisition;
}

interface PullResult {
	content: string;
	page: number;
	totalPages: number;
	device: string;
	percentage: number;
	timestamp: number;
}

const syncedDigests = new Set<string>();
let initialSyncTask: { digest: string; promise: Promise<void> } | null = null;

function getDeviceId(context: ExtensionContext): string {
	let deviceId = context.globalState.get('thiefBook.sync.deviceId') as string | undefined;
	if (!deviceId) {
		deviceId = crypto.randomBytes(8).toString('hex');
		context.globalState.update('thiefBook.sync.deviceId', deviceId);
	}
	return deviceId;
}

function localTimestampKey(digest: string): string {
	return `thiefBook.sync.localTimestamp.${digest}`;
}

function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

type ChecksumMethod = 'binary' | 'filename';

function methodStateKey(binaryDigest: string): string {
	return `thiefBook.sync.checksumMethod.${binaryDigest}`;
}

function configuredChecksumMethod(): 'auto' | ChecksumMethod {
	const value = workspace.getConfiguration().get<string>('thiefBook.sync.checksumMethod', 'auto');
	return value === 'binary' || value === 'filename' ? value : 'auto';
}

function preferredChecksumMethod(context: ExtensionContext, binaryDigest: string): ChecksumMethod {
	const configured = configuredChecksumMethod();
	if (configured !== 'auto') {
		return configured;
	}
	const saved = context.globalState.get(methodStateKey(binaryDigest)) as string | undefined;
	return saved === 'filename' ? 'filename' : 'binary';
}

function documentDigest(filePath: string, binaryDigest: string, method: ChecksumMethod): string {
	return method === 'filename' ? fileNameMd5(filePath) : binaryDigest;
}

function configuredDocumentIdOverride(): string {
	return (workspace.getConfiguration().get<string>('thiefBook.sync.documentId', '') || '').trim();
}

// Push current reading progress to the KOReader sync server
async function pushProgress(context: ExtensionContext, books: book.Book, interactive: boolean): Promise<void> {
	const settings = getSyncSettings();
	if (!settings) {
		if (interactive) {
			window.showWarningMessage('Please configure the sync server URL, username and password first');
		}
		return;
	}
	if (!books.filePath) {
		if (interactive) {
			window.showWarningMessage('Please set a book file path first');
		}
		return;
	}
	const snapshot = books.getProgressSnapshot();
	if (!snapshot) {
		return;
	}
	const binaryDigest = partialMd5(books.filePath);
	const override = configuredDocumentIdOverride();
	const method = preferredChecksumMethod(context, binaryDigest);
	const digest = override || documentDigest(books.filePath, binaryDigest, method);
	const client = new KosyncClient(settings);
	const timestamp = await client.putProgress({
		document: digest,
		progress: snapshot.progress,
		percentage: snapshot.percentage,
		device: settings.deviceName,
		device_id: getDeviceId(context),
	});
	await context.globalState.update(localTimestampKey(binaryDigest), timestamp || nowSeconds());
}

// Pull progress from the KOReader sync server and jump to it
async function pullProgress(context: ExtensionContext, books: book.Book, interactive: boolean): Promise<PullResult | null> {
	const settings = getSyncSettings();
	if (!settings) {
		if (interactive) {
			window.showWarningMessage('Please configure the sync server URL, username and password first');
		}
		return null;
	}
	books.init();
	if (!books.filePath) {
		if (interactive) {
			window.showWarningMessage('Please set a book file path first');
		}
		return null;
	}
	const binaryDigest = partialMd5(books.filePath);
	const filenameDigest = fileNameMd5(books.filePath);
	const configured = configuredChecksumMethod();
	const override = configuredDocumentIdOverride();
	const client = new KosyncClient(settings);

	interface Candidate {
		method: ChecksumMethod;
		record: ProgressRecord;
	}
	const candidates: Candidate[] = [];
	if (override) {
		const record = await client.getProgress(override);
		if (record) {
			candidates.push({ method: 'binary', record });
		}
	} else {
		if (configured !== 'filename') {
			const record = await client.getProgress(binaryDigest);
			if (record) {
				candidates.push({ method: 'binary', record });
			}
		}
		if (configured !== 'binary' && filenameDigest !== binaryDigest) {
			const record = await client.getProgress(filenameDigest);
			if (record) {
				candidates.push({ method: 'filename', record });
			}
		}
	}

	const deviceId = getDeviceId(context);
	const localTimestamp = (context.globalState.get(localTimestampKey(binaryDigest), 0) as number) || 0;
	let chosen: Candidate | undefined;
	if (interactive) {
		if (candidates.length === 0) {
			window.showInformationMessage('No reading progress found on the sync server for this book');
			return null;
		}
		candidates.sort((a, b) => {
			const timeDiff = (b.record.timestamp || 0) - (a.record.timestamp || 0);
			if (timeDiff !== 0) {
				return timeDiff;
			}
			const aSelf = a.record.device_id === deviceId ? 1 : 0;
			const bSelf = b.record.device_id === deviceId ? 1 : 0;
			return aSelf - bSelf;
		});
		chosen = candidates[0];
	} else {
		const eligible = candidates.filter((item) => {
			const remoteTimestamp = typeof item.record.timestamp === 'number' ? item.record.timestamp : 0;
			if (item.record.device_id && item.record.device_id === deviceId) {
				return false;
			}
			return !remoteTimestamp || remoteTimestamp > localTimestamp;
		});
		if (eligible.length === 0) {
			return null;
		}
		eligible.sort((a, b) => (b.record.timestamp || 0) - (a.record.timestamp || 0));
		chosen = eligible[0];
	}

	const remote = chosen.record;
	await context.globalState.update(methodStateKey(binaryDigest), chosen.method);
	const remoteTimestamp = typeof remote.timestamp === 'number' ? remote.timestamp : 0;
	const content = await books.jumpToPercentage(remote.percentage);
	if (!content) {
		return null;
	}
	const timestamp = remoteTimestamp || nowSeconds();
	await context.globalState.update(localTimestampKey(binaryDigest), timestamp);
	syncedDigests.add(binaryDigest);
	return {
		content,
		page: books.curr_page_number,
		totalPages: books.page,
		device: remote.device || '',
		percentage: remote.percentage,
		timestamp,
	};
}

// Pull once after opening a book so the first page turn cannot overwrite newer remote progress
async function ensureInitialSync(context: ExtensionContext): Promise<void> {
	if (!isSyncEnabled() || !getSyncSettings()) {
		return;
	}
	const filePath = (workspace.getConfiguration().get<string>('thiefBook.filePath', '') || '').trim();
	if (!filePath) {
		return;
	}
	let digest: string;
	try {
		digest = partialMd5(filePath);
	} catch (error) {
		return;
	}
	if (syncedDigests.has(digest)) {
		return;
	}
	if (initialSyncTask && initialSyncTask.digest === digest) {
		await initialSyncTask.promise;
		return;
	}
	const task = (async () => {
		try {
			const books = new book.Book(context);
			const result = await pullProgress(context, books, false);
			if (result) {
				window.setStatusBarMessage(result.content);
			}
			syncedDigests.add(digest);
		} catch (error) {
			console.warn('Thief-Book failed to auto-sync progress:', error);
		}
	})();
	initialSyncTask = { digest, promise: task };
	try {
		await task;
	} finally {
		if (initialSyncTask && initialSyncTask.promise === task) {
			initialSyncTask = null;
		}
	}
}

function getOpdsSettings(): { settings: OpdsSettings; downloadDir: string } | null {
	const cfg = workspace.getConfiguration();
	const url = (cfg.get<string>('thiefBook.opds.url', '') || '').trim();
	if (!url) {
		return null;
	}
	const username = (cfg.get<string>('thiefBook.opds.username', '') || '').trim();
	const password = cfg.get<string>('thiefBook.opds.password', '') || '';
	const configuredDir = (cfg.get<string>('thiefBook.opds.downloadDir', '') || '').trim();
	const downloadDir = configuredDir || path.join(os.homedir(), '.thief-book', 'books');
	return { settings: { url, username, password }, downloadDir };
}

function pickAcquisition(entry: OpdsEntry): OpdsAcquisition | undefined {
	const preferred = entry.acquisitions.find((item) => item.format === 'epub')
		|| entry.acquisitions.find((item) => item.format === 'txt')
		|| entry.acquisitions[0];
	return preferred;
}

// Browse an OPDS catalog and download a book
async function browseOpdsCatalog(context: ExtensionContext): Promise<void> {
	const opdsInfo = getOpdsSettings();
	if (!opdsInfo) {
		window.showWarningMessage('Please configure the OPDS URL (thiefBook.opds.url) first');
		return;
	}
	const { settings, downloadDir } = opdsInfo;
	let feedUrl = settings.url;

	while (true) {
		const feed = await fetchOpdsFeed(settings, feedUrl);
		const items: OpdsQuickPickItem[] = [];

		for (let i = 0; i < feed.entries.length; i++) {
			const entry = feed.entries[i];
			if (entry.navigationUrl) {
				items.push({
					label: `📁 ${entry.title}`,
					description: entry.author || 'Catalog',
					detail: entry.summary || undefined,
					kind: 'nav',
					href: entry.navigationUrl,
				});
			} else if (entry.acquisitions.length > 0) {
				const acquisition = pickAcquisition(entry)!;
				const formatLabel = acquisition.format === 'other' ? 'Other format' : acquisition.format.toUpperCase();
				items.push({
					label: `📖 ${entry.title}`,
					description: (entry.author ? `${entry.author} · ` : '') + formatLabel,
					detail: entry.summary || undefined,
					kind: 'download',
					entry,
					acquisition,
				});
			}
		}

		if (feed.nextUrl) {
			items.push({
				label: '➡️ Next page',
				kind: 'next',
				href: feed.nextUrl,
			});
		}

		if (items.length === 0) {
			window.showInformationMessage('OPDS catalog is empty');
			return;
		}

		const picked = await window.showQuickPick(items, {
			placeHolder: `OPDS: ${feed.title || feedUrl}`,
		});
		if (!picked) {
			return;
		}

		if (picked.kind === 'nav' || picked.kind === 'next') {
			if (picked.href) {
				feedUrl = picked.href;
				continue;
			}
			return;
		}

		const entry = picked.entry!;
		const acquisition = picked.acquisition!;
		if (acquisition.format === 'other') {
			window.showWarningMessage('Unsupported book format. Only EPUB and TXT are currently supported');
			return;
		}

		window.setStatusBarMessage(`Downloading: ${entry.title}...`);
		const destPath = path.join(downloadDir, fileNameForAcquisition(entry, acquisition));
		await downloadOpdsFile(settings, acquisition.href, destPath);
		await workspace.getConfiguration().update('thiefBook.filePath', destPath, true);
		window.showInformationMessage(`Downloaded and set as the current book: ${destPath}`);

		const books = new book.Book(context);
		let content = await books.jumpToPercentage(0);
		if (isSyncEnabled() && getSyncSettings()) {
			try {
				const synced = await pullProgress(context, books, false);
				if (synced) {
					content = synced.content;
				}
				syncedDigests.add(partialMd5(destPath));
			} catch (error) {
				console.warn('Thief-Book failed to pull progress:', error);
			}
		}
		if (content) {
			window.setStatusBarMessage(content);
		}
		return;
	}
}

// Record local reading time after a page turn and push progress when enabled
async function afterPageTurn(context: ExtensionContext, books: book.Book): Promise<void> {
	if (!books.filePath) {
		return;
	}
	try {
		const digest = partialMd5(books.filePath);
		await context.globalState.update(localTimestampKey(digest), nowSeconds());
		if (isSyncEnabled()) {
			// Push in the background so page turns are not blocked
			pushProgress(context, books, false).catch((error) => {
				console.warn('Thief-Book failed to sync progress:', error);
			});
		}
	} catch (error) {
		console.warn('Thief-Book failed to sync progress:', error);
	}
}

// this method is called when your extension is activated
// your extension is activated the very first time the command is executed
export function activate(context: ExtensionContext) {

	// Use the console to output diagnostic information (console.log) and errors (console.error)
	// This line of code will only be executed once when your extension is activated
	console.log('Congratulations, your extension "thief-book" is now active!');

	// The command has been defined in the package.json file
	// Now provide the implementation of the command with registerCommand
	// The commandId parameter must match the command field in package.json

	// Boss key
	let displayCode = commands.registerCommand('extension.displayCode', () => {

		let lauage_arr_list = [
			'Java - System.out.println("Hello World");',
			'C++ - cout << "Hello, world!" << endl;',
			'C - printf("Hello, World!");',
			'Python - print("Hello, World!")',
			'PHP - echo "Hello World!";',
			'Ruby - puts "Hello World!";',
			'Perl - print "Hello, World!";',
			'Lua - print("Hello World!")',
			'Scala - println("Hello, world!")',
			'Golang - fmt.Println("Hello, World!")'
		];

		var index = Math.floor((Math.random() * lauage_arr_list.length));
		window.setStatusBarMessage(lauage_arr_list[index]);
	});

	// Next page
	let getNextPage = commands.registerCommand('extension.getNextPage', async () => {
		try {
			await ensureInitialSync(context);
			let books = new book.Book(context);
			const content = await books.getNextPage();
			window.setStatusBarMessage(content);
			await afterPageTurn(context, books);
		} catch (error) {
			window.showErrorMessage(`Failed to read: ${error}`);
		}
	});

	// Previous page
	let getPreviousPage = commands.registerCommand('extension.getPreviousPage', async () => {
		try {
			await ensureInitialSync(context);
			let books = new book.Book(context);
			const content = await books.getPreviousPage();
			window.setStatusBarMessage(content);
			await afterPageTurn(context, books);
		} catch (error) {
			window.showErrorMessage(`Failed to read: ${error}`);
		}
	});

	// Jump to a specific page
	let getJumpingPage = commands.registerCommand('extension.getJumpingPage', async () => {
		try {
			await ensureInitialSync(context);
			let books = new book.Book(context);
			const content = await books.getJumpingPage();
			window.setStatusBarMessage(content);
			await afterPageTurn(context, books);
		} catch (error) {
			window.showErrorMessage(`Failed to read: ${error}`);
		}
	});

	// Browse an OPDS catalog and fetch a book
	let openOpdsCatalog = commands.registerCommand('extension.openOpdsCatalog', async () => {
		try {
			await browseOpdsCatalog(context);
		} catch (error) {
			window.showErrorMessage(`OPDS failed: ${error}`);
		}
	});

	// Manually pull reading progress
	let syncPullProgress = commands.registerCommand('extension.syncPullProgress', async () => {
		try {
			let books = new book.Book(context);
			const result = await pullProgress(context, books, true);
			if (result) {
				window.setStatusBarMessage(result.content);
				const percent = (result.percentage * 100).toFixed(2);
				window.showInformationMessage(
					`Pulled server progress: page ${result.page}/${result.totalPages} (${percent}%, from device: ${result.device || 'unknown'})`
				);
			}
		} catch (error) {
			window.showErrorMessage(`Sync failed: ${error}`);
		}
	});

	// Manually push reading progress
	let syncPushProgress = commands.registerCommand('extension.syncPushProgress', async () => {
		try {
			let books = new book.Book(context);
			const content = await books.getJumpingPage();
			if (content) {
				window.setStatusBarMessage(content);
			}
			await pushProgress(context, books, true);
			if (content) {
				window.showInformationMessage('Current reading progress pushed to the sync server');
			}
		} catch (error) {
			window.showErrorMessage(`Sync failed: ${error}`);
		}
	});

	context.subscriptions.push(displayCode);
	context.subscriptions.push(getNextPage);
	context.subscriptions.push(getPreviousPage);
	context.subscriptions.push(getJumpingPage);
	context.subscriptions.push(syncPullProgress);
	context.subscriptions.push(syncPushProgress);
	context.subscriptions.push(openOpdsCatalog);

	// Try to auto-pull on startup
	setTimeout(() => {
		ensureInitialSync(context);
	}, 0);

	// Try to auto-pull after switching books or enabling sync
	context.subscriptions.push(workspace.onDidChangeConfiguration((e) => {
		if (e.affectsConfiguration('thiefBook.filePath') || e.affectsConfiguration('thiefBook.sync')) {
			ensureInitialSync(context);
		}
	}));
}

// this method is called when your extension is deactivated
export function deactivate() { }
