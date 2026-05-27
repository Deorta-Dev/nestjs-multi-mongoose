import * as mongodb from 'mongodb';
import { Observable } from 'rxjs';
import { UpdateBulkData } from './update-bulk-data';
import { BaseEntity } from '../classes';

export interface MultiMongooseOrmInterface<T> {
  create(
    document: Record<string, any> | Partial<T & BaseEntity>,
  ): Observable<T & BaseEntity>;

  createMany(
    documents: Array<Record<string, any> | Partial<T & BaseEntity>>,
    options?: Record<string, any>,
  ): Observable<any>;

  find(
    query: any,
    project?: any,
    queryOptions?: any,
  ): Observable<(T & BaseEntity)[]>;

  count(query: any): Observable<number>;

  findOne(
    query: any,
    project?: any,
    queryOptions?: any,
  ): Observable<T & BaseEntity>;

  findOneAndUpdate(
    query: any,
    document: any,
    options?: any,
  ): Observable<T & BaseEntity>;

  findOneAndDelete(query: any, options?: any): Observable<T & BaseEntity>;

  updateMany(query: any, document: any): Observable<any>;

  updateOne(query: any, document: any): Observable<any>;

  updateObject(object: any): Observable<any>;

  aggregate<R = Record<string, any>>(
    pipeline: any[],
    transformInClass?: boolean,
  ): Observable<R[]>;

  deleteMany(query: any): Observable<any>;

  upsert(query: any, data: any): Observable<Record<string, any>>;

  upsertBulk(
    bulkData: UpdateBulkData<T>[],
  ): Observable<mongodb.BulkWriteResult>;

  updateBulk(
    bulkData: UpdateBulkData<T>[],
  ): Observable<mongodb.BulkWriteResult>;
}
