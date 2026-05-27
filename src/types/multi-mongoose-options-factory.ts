import { MultiMongooseModuleOptions } from './multi-mongoose-module-options';

export interface MultiMongooseOptionsFactory {
  createMultiMongooseOptions():
    | MultiMongooseModuleOptions
    | Promise<MultiMongooseModuleOptions>;
}
