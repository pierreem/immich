import request from 'supertest';
import { TvController } from 'src/controllers/tv.controller.js';
import { TvService } from 'src/services/tv.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(TvController.name, () => {
  let ctx: ControllerContext;
  const service = mockBaseService(TvService);

  beforeAll(async () => {
    ctx = await controllerSetup(TvController, [{ provide: TvService, useValue: service }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    service.resetAllMocks();
    ctx.reset();
  });

  it('should let a TV start a pairing without an account', async () => {
    const { status } = await request(ctx.getHttpServer()).post('/tv/pairing').send({ name: 'Salon' });
    expect(status).toBe(201);
    expect(ctx.authenticate).not.toHaveBeenCalled();
  });

  it('should pass the token of the TV', async () => {
    await request(ctx.getHttpServer()).get('/tv/photos').set('x-immich-tv-token', 'secret');
    expect(service.getPhotos).toHaveBeenCalledWith('secret');
  });

  it('should require an account to connect a TV', async () => {
    await request(ctx.getHttpServer()).post('/tv/devices').send({ code: 'ABC234', albumId: factory.uuid() });
    expect(ctx.authenticate).toHaveBeenCalled();
  });

  it('should require a valid album', async () => {
    const { status, body } = await request(ctx.getHttpServer())
      .post('/tv/devices')
      .send({ code: 'ABC234', albumId: 'invalid' });
    expect(status).toBe(400);
    expect(body).toEqual(factory.responses.validationError([{ path: ['albumId'], message: 'Invalid UUID' }]));
  });
});
