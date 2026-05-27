import { Inject } from '@nestjs/common';
import { getMultiModelToken } from '../functions';

/**
 * Inject a `MultiBaseRepositoryService<T>` that replicates operations across
 * all configured MongoDB connections.
 *
 * @example
 * constructor(
 *   @InjectMultiModel(User.name)
 *   private readonly userRepo: MultiBaseRepositoryService<User>,
 * ) {}
 */
export const InjectMultiModel = (modelName: string): ParameterDecorator =>
  Inject(getMultiModelToken(modelName));