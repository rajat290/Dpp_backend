import 'reflect-metadata';
import { config } from 'dotenv';
import { resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

config({ path: resolve(__dirname, '../../.env.local'), override: false });
config({ path: resolve(__dirname, '../.env'), override: false });
process.env.INTEGRATION_SYNC_WORKER_ENABLED='true';

async function bootstrap(){
 const app=await NestFactory.createApplicationContext(AppModule,{logger:['log','warn','error']});
 const shutdown=async()=>{await app.close();process.exit(0);};
 process.on('SIGTERM',()=>void shutdown());
 process.on('SIGINT',()=>void shutdown());
 process.stdout.write('FibraTrace integration sync worker is running.\n');
}
bootstrap().catch(error=>{
 process.stderr.write(`${error instanceof Error?error.stack:String(error)}\n`);
 process.exit(1);
});
