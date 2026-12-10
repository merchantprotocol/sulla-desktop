// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { S3Client, HeadObjectCommand, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
/** Credentials live only in this client's memory, never in destination configuration. */
export class AwsS3BackupClient {
    client;
    constructor(endpoint, credentials, region = 'us-east-1') {
        const url = new URL(endpoint);
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
            throw new Error('S3 backups require a credential-free HTTPS endpoint');
        this.client = new S3Client({ endpoint: url.toString(), region, forcePathStyle: true, credentials, followRegionRedirects: false });
    }
    async head(Bucket, Key) {
        try {
            await this.client.send(new HeadObjectCommand({ Bucket, Key }));
            return true;
        }
        catch (error) {
            if (error?.$metadata?.httpStatusCode === 404)
                return false;
            throw new Error('S3 backup object lookup failed');
        }
    }
    async upload(Bucket, Key, Body, ContentLength) {
        try {
            await this.client.send(new PutObjectCommand({ Bucket, Key, Body, ContentLength, IfNoneMatch: '*' }));
        }
        catch (error) {
            if (error?.$metadata?.httpStatusCode !== 412)
                throw new Error('S3 backup object upload failed');
        }
    }
    put(bucket, key, value) { return this.upload(bucket, key, value, value.byteLength); }
    async putFile(bucket, key, source) {
        const body = createReadStream(source);
        try {
            await this.upload(bucket, key, body, (await stat(source)).size);
        }
        finally {
            body.destroy();
        }
    }
    async get(Bucket, Key) {
        try {
            const response = await this.client.send(new GetObjectCommand({ Bucket, Key }));
            if (!response.Body)
                throw new Error('Missing S3 object body');
            return Buffer.from(await response.Body.transformToByteArray());
        }
        catch {
            throw new Error('S3 backup object download failed');
        }
    }
    async delete(Bucket, Key) {
        try {
            await this.client.send(new DeleteObjectCommand({ Bucket, Key }));
        }
        catch {
            throw new Error('S3 backup object deletion failed');
        }
    }
    close() { this.client.destroy(); }
}
