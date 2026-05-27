import { Prop, Schema } from '@nestjs/mongoose';

@Schema()
export class BaseEntity {
  _id?: any;

  @Prop({ type: Date, default: Date.now })
  createdTime?: Date;

  @Prop({ type: Date, default: Date.now })
  updatedTime?: Date;
}
