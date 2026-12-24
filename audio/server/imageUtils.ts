import { existsSync, mkdirSync, writeFile, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileExtension, imagesDir } from "./settings"
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const saveImage = async (imageData: string, fileName: string): Promise<string | undefined> => {
    // Check if it's a URL - written by DannyTheHeretic (thank you)
    if (imageData.startsWith('http://') || imageData.startsWith('https://') || imageData.startsWith('file://')) {
        console.log('Processing image URL');
        return await downloadImage(imageData, fileName);
    }

    // Handle both base64 and binary image data
    if (imageData.startsWith('data:image')) {
        console.log('Processing base64 image data');
        return await saveBase64Image(imageData, fileName);
    } else {
        // Assume it's raw binary data
        console.log('Processing binary image data');
        return await saveBinaryImage(imageData, fileName);
    }
}


const downloadImage = async (url: string, fileName: string): Promise<string | undefined> => {
    try {
        // Handle local files
        if (url.startsWith('file://')) {
            return await handleLocalFile(url, fileName, imagesDir);
        }

        // Download from url
        const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok) {
            console.error(`Failed to fetch image: ${response.status} ${response.statusText}`); 
            return;
        }
        const contentType = response.headers.get('content-type') || '';
        const declaredLength = Number(response.headers.get('content-length') || 0);
        if (!contentType.toLowerCase().startsWith('image/') || declaredLength > MAX_IMAGE_BYTES) {
            console.error(`Refused image: ${contentType || 'no type'}, ${declaredLength} bytes`);
            await response.body?.cancel();
            return;
        }
        const data = Buffer.from(await response.arrayBuffer());
        if (data.length > MAX_IMAGE_BYTES) {
            console.error(`Refused image: ${data.length} bytes`);
            return;
        }

        const filePath = join(imagesDir, `${fileName}.${fileExtension}`);
        await fs.writeFile(filePath, data);
        console.log(`Successfully downloaded image: ${fileName}.${fileExtension}`);
        return `/resource/image/audio/${fileName}.${fileExtension}`;
        
    } catch (error) {
        console.error(`Failed to download image: ${error instanceof Error ? error.message : 'Unknown error'}`);
        return;
    }
}


const handleLocalFile = async (fileUrl: string, fileName: string, imagesDir: string): Promise<string | undefined> => {
    try {
        // Convert file:// URL to local path
        const localPath = fileURLToPath(fileUrl);
        if (!/\.(?:jpe?g|png|gif|webp|bmp)$/i.test(localPath)) {
            console.error('Refused local artwork that is not an image file');
            return;
        }
        const info = await fs.stat(localPath).catch(() => undefined);
        if (info && (!info.isFile() || info.size > MAX_IMAGE_BYTES)) {
            console.error('Refused local artwork: not a file or too large');
            return;
        }
        
        // Check if local file exists
        if (!existsSync(localPath)) {
            console.error(`Local file does not exist: ${localPath}`);
            return;
        }

        // Always save as PNG for compatibility
        const targetPath = join(imagesDir, `${fileName}.${fileExtension}`);
        
        // Read the local file and copy it
        await fs.copyFile(localPath, targetPath);
        
        console.log(`Successfully copied local file: ${fileName}.${fileExtension}`);
        return `/resource/image/audio/${fileName}.${fileExtension}`;
        
    } catch (error) {
        console.error(`Failed to handle local file: ${error instanceof Error ? error.message : 'Unknown error'}`);
        return;
    }
}


const saveBase64Image = async (base64Image: string, fileName: string): Promise<string | undefined> => {
    // Extract the image format from the data URL
    const matches = base64Image.match(/^data:image\/([a-zA-Z+]+);base64,/);
    if (!matches) {
        console.error('Invalid base64 image format');
        return;
    }

    const imageFormat = matches[1];
    const base64Data = base64Image.replace(/^data:image\/[a-zA-Z+]+;base64,/, '');

    // Create the images directory if it doesn't exist
    const imagesDir = join(__dirname, '../images');
    if (!existsSync(imagesDir)) {
        console.log('Creating images directory');
        mkdirSync(imagesDir, { recursive: true });
    }

    // Generate file path with correct extension
    const filePath = join(imagesDir, `${fileName}.${imageFormat}`);

    // Write the file and return a promise
    return new Promise((resolve, reject) => {
        writeFile(filePath, base64Data, 'base64', (err) => {
            if (err) {
                console.error(`Failed to save base64 image: ${err.message}`);
                reject(err);
                return;
            }
            console.log(`Successfully saved base64 image: ${fileName}.${imageFormat}`);
            resolve(`/resource/image/audio/${fileName}.${imageFormat}`);
        });
    });
}

const saveBinaryImage = async (binaryData: string, fileName: string): Promise<string | undefined> => {

    // Generate file path (assuming png as default)
    const filePath = join(imagesDir, `${fileName}.png`);

    // Write the file and return a promise
    return new Promise((resolve, reject) => {
        writeFile(filePath, binaryData, 'binary', (err) => {
            if (err) {
                console.error(`Failed to save binary image: ${err.message}`);
                reject(err);
                return;
            }
            console.log(`Successfully saved binary image: ${fileName}.png`);
            resolve(`/resource/image/audio/${fileName}.png`);
        });
    });
}

export async function deleteImages() {
    const imagesDir = join(__dirname, '../images')

    if (existsSync(imagesDir)) {
        const files = readdirSync(imagesDir)
        for (const file of files) {
            unlinkSync(join(imagesDir, file))
        }
    }
}
