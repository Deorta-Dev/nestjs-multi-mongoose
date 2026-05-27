export interface UpdateBulkData<T> {
  query: Partial<T> | Record<string, any>;
  document: Partial<T> | Record<string, any>;
}
