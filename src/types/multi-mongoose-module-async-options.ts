import { ModuleMetadata, Type } from '@nestjs/common';
import { MultiMongooseModuleOptions } from './multi-mongoose-module-options';
import { MultiMongooseOptionsFactory } from './multi-mongoose-options-factory';

export interface MultiMongooseModuleAsyncOptions extends Pick<
  ModuleMetadata,
  'imports'
> {
  useFactory?: (
    ...args: any[]
  ) => MultiMongooseModuleOptions | Promise<MultiMongooseModuleOptions>;
  inject?: any[];
  useClass?: Type<MultiMongooseOptionsFactory>;
  useExisting?: Type<MultiMongooseOptionsFactory>;
}
