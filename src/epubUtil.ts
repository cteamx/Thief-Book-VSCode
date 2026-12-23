import * as fs from "fs";
import * as path from "path";
import * as JSZip from "jszip";
import * as xmldom from "xmldom";
import * as xpath from "xpath";

const DOMParser = xmldom.DOMParser;

/**
 * Utility class for parsing EPUB files and extracting text content
 */
export class EpubParser {
    private epubPath: string;
    private zip: JSZip | null = null;
    private opfContent: string = "";
    private spineItems: string[] = [];
    private textContent: string = "";

    constructor(epubPath: string) {
        this.epubPath = epubPath;
    }

    /**
     * Initialize and parse the EPUB file
     */
    async init(): Promise<void> {
        try {
            // Read the EPUB file (ZIP format)
            const epubBuffer = fs.readFileSync(this.epubPath);
            // Convert Buffer to Uint8Array for JSZip compatibility
            const uint8Array = new Uint8Array(epubBuffer);
            this.zip = await JSZip.loadAsync(uint8Array);

            // Locate and parse container.xml
            const containerFile = this.zip.file("META-INF/container.xml");
            if (!containerFile) {
                throw new Error("container.xml not found");
            }
            const containerXml = await containerFile.async("string");

            // Extract the OPF file path
            const opfPath = this.extractOpfPath(containerXml);
            if (!opfPath) {
                throw new Error("OPF file path not found");
            }

            // Read and parse the OPF file
            const opfFile = this.zip.file(opfPath);
            if (opfFile) {
                this.opfContent = await opfFile.async("string") || "";
            } else {
                this.opfContent = "";
            }
            this.spineItems = this.extractSpineItems(this.opfContent, opfPath);

            // Extract text from all chapters
            this.textContent = await this.extractAllText();
        } catch (error) {
            throw new Error(`Failed to parse EPUB: ${error}`);
        }
    }

    /**
     * Extract the OPF file path from container.xml
     */
    private extractOpfPath(containerXml: string): string | null {
        try {
            const parser = new DOMParser();
            const doc = parser.parseFromString(containerXml, "text/xml");
            const select = xpath.useNamespaces({ "n": "urn:oasis:names:tc:opendocument:xmlns:container" });
            const result = select("//n:rootfile/@full-path", doc);
            if (result && Array.isArray(result) && result.length > 0) {
                const node = result[0] as Attr;
                return node ? node.value : null;
            }
            return null;
        } catch (error) {
            // Fall back to a simple regex match if xpath fails
            const match = containerXml.match(/full-path="([^"]+)"/);
            return match ? match[1] : null;
        }
    }

    /**
     * Extract spine items (chapter order) from the OPF file
     */
    private extractSpineItems(opfContent: string, opfPath: string): string[] {
        const parser = new DOMParser();
        const doc = parser.parseFromString(opfContent, "text/xml");
        const opfDir = path.dirname(opfPath);

        // Extract the manifest file map
        const manifest: { [id: string]: string } = {};
        const manifestNodes = doc.getElementsByTagName("item");
        for (let i = 0; i < manifestNodes.length; i++) {
            const item = manifestNodes[i];
            const id = item.getAttribute("id");
            const href = item.getAttribute("href");
            if (id && href) {
                // Resolve relative paths
                const fullPath = path.join(opfDir, href).replace(/\\/g, "/");
                manifest[id] = fullPath;
            }
        }

        // Extract spine order
        const spineItems: string[] = [];
        const spineNodes = doc.getElementsByTagName("itemref");
        for (let i = 0; i < spineNodes.length; i++) {
            const idref = spineNodes[i].getAttribute("idref");
            if (idref && manifest[idref]) {
                spineItems.push(manifest[idref]);
            }
        }

        return spineItems;
    }

    /**
     * Extract text content from all chapters
     */
    private async extractAllText(): Promise<string> {
        const allText: string[] = [];

        for (const itemPath of this.spineItems) {
            try {
                if (this.zip) {
                    const htmlFile = this.zip.file(itemPath);
                    if (htmlFile) {
                        const htmlContent = await htmlFile.async("string");
                        if (htmlContent) {
                            const text = this.extractTextFromHtml(htmlContent);
                            if (text.trim()) {
                                allText.push(text);
                            }
                        }
                    }
                }
            } catch (error) {
                // Skip unreadable chapters
                console.warn(`Unable to read chapter: ${itemPath}`, error);
            }
        }

        return allText.join(" ");
    }

    /**
     * Extract plain text from HTML/XHTML
     */
    private extractTextFromHtml(html: string): string {
        // Strip HTML tags and extract text
        let text = html
            .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "") // Remove script
            .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "") // Remove style
            .replace(/<[^>]+>/g, " ") // Remove all HTML tags
            .replace(/&nbsp;/g, " ")
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, "&")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&#8217;/g, "'")
            .replace(/&#8220;/g, '"')
            .replace(/&#8221;/g, '"')
            .replace(/&#8211;/g, "-")
            .replace(/&#8212;/g, "--")
            .replace(/&[a-z]+;/gi, " ") // Remove other HTML entities
            .replace(/\s+/g, " ") // Collapse whitespace
            .trim();

        return text;
    }

    /**
     * Get the full text content
     */
    getText(): string {
        return this.textContent;
    }
}

