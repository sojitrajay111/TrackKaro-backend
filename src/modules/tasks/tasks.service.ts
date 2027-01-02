import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { CreateTaskDto } from './dto/create-task.dto';
import { UpdateTaskDto } from './dto/update-task.dto';
import { PlannerTask, TaskDocument } from './schemas/task.schema';

export interface PublicTask {
  id: string;
  title: string;
  notes?: string;
  dueDate: string;
  dueTime?: string;
  status: PlannerTask['status'];
  priority: PlannerTask['priority'];
  scope: NonNullable<PlannerTask['scope']>;
}

@Injectable()
export class TasksService {
  constructor(@InjectModel(PlannerTask.name) private readonly taskModel: Model<TaskDocument>) {}

  async findInRange(userId: string, from: string, to: string): Promise<PublicTask[]> {
    const docs = await this.taskModel
      .find({ userId, dueDate: { $gte: from, $lte: to } })
      .sort({ dueDate: 1, status: 1 })
      .exec();
    return docs.map((doc) => this.toPublic(doc));
  }

  async create(userId: string, dto: CreateTaskDto): Promise<PublicTask> {
    const doc = await this.taskModel.create({
      userId,
      title: dto.title.trim(),
      // Date part only: range queries compare YYYY-MM-DD text.
      dueDate: dto.dueDate.slice(0, 10),
      notes: dto.notes?.trim(),
      dueTime: dto.dueTime,
      priority: dto.priority ?? 'medium',
      scope: dto.scope ?? 'personal',
      status: 'todo',
    });
    return this.toPublic(doc);
  }

  async update(userId: string, id: string, dto: UpdateTaskDto): Promise<PublicTask> {
    const patch: Record<string, unknown> = { ...dto };
    if (dto.dueDate !== undefined) patch.dueDate = dto.dueDate.slice(0, 10);
    if (dto.title !== undefined) patch.title = dto.title.trim();
    if (dto.notes !== undefined) patch.notes = dto.notes.trim() || undefined;
    if (dto.dueTime === null) patch.dueTime = null;

    if (dto.status) {
      const existing = await this.taskModel.findOne({ _id: id, userId }).exec();
      if (existing && existing.status !== dto.status) {
        patch.completedAt = dto.status === 'done' ? new Date() : undefined;
      }
    }

    // Mongoose drops `undefined` from an update, so fields being cleared (blank notes, a reopened
    // task's completedAt) go through $unset; otherwise the old value would survive.
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, 1> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) $unset[key] = 1;
      else $set[key] = value;
    }
    const doc = await this.taskModel
      .findOneAndUpdate(
        { _id: id, userId },
        { $set, ...(Object.keys($unset).length ? { $unset } : {}) },
        { new: true },
      )
      .exec();
    if (!doc) throw new NotFoundException('Task not found');
    return this.toPublic(doc);
  }

  async remove(userId: string, id: string): Promise<void> {
    const result = await this.taskModel.deleteOne({ _id: id, userId }).exec();
    if (result.deletedCount === 0) throw new NotFoundException('Task not found');
  }

  async deleteAllForUser(userId: string): Promise<void> {
    await this.taskModel.deleteMany({ userId }).exec();
  }

  private toPublic(doc: TaskDocument): PublicTask {
    return {
      id: String(doc._id),
      title: doc.title,
      notes: doc.notes,
      dueDate: doc.dueDate,
      dueTime: doc.dueTime ?? undefined,
      status: doc.status,
      priority: doc.priority,
      scope: doc.scope ?? 'personal',
    };
  }
}
