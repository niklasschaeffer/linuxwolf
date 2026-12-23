/*
 * gpu-screen-recorder plugin: paints Archon's chat overlay over the recorded
 * picture, so the game's chat is not in the video.
 *
 *   LINUXWOLF_COVER=x,y,width,height,output_width,output_height
 *   LINUXWOLF_COVER_COLOR=rrggbb    colour of the box (default: black)
 *   LINUXWOLF_COVER_IMAGE=<file>    optional picture on the box, raw RGBA,
 *                                   width x height, top row first
 *
 * The box is given in pixels of the output size the recording is fitted into.
 * gpu-screen-recorder leaves out the black bars, so the video can be smaller.
 * Built on first use by src/recorder/backend.js:
 *   cc -shared -fPIC -O2 -o gsr-chat-cover.so gsr-chat-cover.c -ldl -lm
 *
 * If the box cannot be painted, loading fails and with it the recording: a
 * video that shows the chat anyway would be worse. Without a usable picture
 * the plain box remains.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <math.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>

/* Interface of gpu-screen-recorder's plugin/plugin.h (version 0.1). */
typedef struct { unsigned int width, height; } draw_params;
typedef struct { unsigned int width, height, fps; int color_depth, graphics_api; } init_params;
typedef struct {
    const char *name;
    unsigned int version;
    void *userdata;
    void (*draw)(const draw_params *params, void *userdata);
    bool (*is_damaged)(void *userdata);
    void (*clear_damage)(void *userdata);
} init_return;

#define GL_SCISSOR_TEST 0x0C11
#define GL_COLOR_CLEAR_VALUE 0x0C22
#define GL_COLOR_BUFFER_BIT 0x4000
#define GL_TEXTURE_2D 0x0DE1
#define GL_TEXTURE_BINDING_2D 0x8069
#define GL_RGBA 0x1908
#define GL_RGBA8 0x8058
#define GL_UNSIGNED_BYTE 0x1401
#define GL_LINEAR 0x2601
#define GL_READ_FRAMEBUFFER 0x8CA8
#define GL_READ_FRAMEBUFFER_BINDING 0x8CAA
#define GL_COLOR_ATTACHMENT0 0x8CE0
#define GL_FRAMEBUFFER_COMPLETE 0x8CD5

static void (*gl_enable)(unsigned int);
static void (*gl_disable)(unsigned int);
static void (*gl_scissor)(int, int, int, int);
static void (*gl_clear_color)(float, float, float, float);
static void (*gl_clear)(unsigned int);
static void (*gl_get_floatv)(unsigned int, float *);

/* Only needed for the picture. */
static void (*gl_get_integerv)(unsigned int, int *);
static void (*gl_gen_textures)(int, unsigned int *);
static void (*gl_bind_texture)(unsigned int, unsigned int);
static void (*gl_tex_image)(unsigned int, int, int, int, int, int, unsigned int, unsigned int, const void *);
static void (*gl_gen_framebuffers)(int, unsigned int *);
static void (*gl_bind_framebuffer)(unsigned int, unsigned int);
static void (*gl_framebuffer_texture)(unsigned int, unsigned int, unsigned int, unsigned int, int);
static unsigned int (*gl_check_framebuffer)(unsigned int);
static void (*gl_blit_framebuffer)(int, int, int, int, int, int, int, int, unsigned int, unsigned int);

static double cover[6];
static float color[3];
static unsigned char *pixels; /* the picture until it is uploaded */
static unsigned int picture;  /* framebuffer with the picture, 0 = none */

static void *gl(void *lib, const char *name) {
    void *f = lib ? dlsym(lib, name) : NULL;
    if (!f) fprintf(stderr, "linuxwolf chat cover: %s not found\n", name);
    return f;
}

/* Upload the picture. Restores the bindings it changes. */
static void upload(void) {
    int old_texture = 0, old_framebuffer = 0;
    unsigned int texture = 0, framebuffer = 0;
    gl_get_integerv(GL_TEXTURE_BINDING_2D, &old_texture);
    gl_get_integerv(GL_READ_FRAMEBUFFER_BINDING, &old_framebuffer);
    gl_gen_textures(1, &texture);
    gl_bind_texture(GL_TEXTURE_2D, texture);
    gl_tex_image(GL_TEXTURE_2D, 0, GL_RGBA8, (int)cover[2], (int)cover[3], 0, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
    gl_gen_framebuffers(1, &framebuffer);
    gl_bind_framebuffer(GL_READ_FRAMEBUFFER, framebuffer);
    gl_framebuffer_texture(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, texture, 0);
    if (gl_check_framebuffer(GL_READ_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE) picture = framebuffer;
    else fprintf(stderr, "linuxwolf chat cover: the picture cannot be drawn, using a plain box\n");
    gl_bind_framebuffer(GL_READ_FRAMEBUFFER, (unsigned int)old_framebuffer);
    gl_bind_texture(GL_TEXTURE_2D, (unsigned int)old_texture);
    free(pixels);
    pixels = NULL;
}

static void draw(const draw_params *p, void *userdata) {
    (void)userdata;
    /* Output size -> video: same scale both ways, minus the black bars. */
    const double kx = p->width / cover[4], ky = p->height / cover[5];
    const double k = kx > ky ? kx : ky;
    const double left = (cover[0] - (cover[4] - p->width / k) / 2) * k;
    const double top = (cover[1] - (cover[5] - p->height / k) / 2) * k;
    /* gpu-screen-recorder keeps the top row of the picture at y = 0. */
    const int x0 = (int)floor(left), y0 = (int)floor(top);
    const int x1 = (int)ceil(left + cover[2] * k), y1 = (int)ceil(top + cover[3] * k);
    float old[4] = {0, 0, 0, 0};
    gl_get_floatv(GL_COLOR_CLEAR_VALUE, old);
    gl_enable(GL_SCISSOR_TEST);
    gl_scissor(x0, y0, x1 - x0, y1 - y0);
    gl_clear_color(color[0], color[1], color[2], 1);
    gl_clear(GL_COLOR_BUFFER_BIT);
    gl_disable(GL_SCISSOR_TEST);
    gl_clear_color(old[0], old[1], old[2], old[3]);

    if (pixels) upload();
    if (picture) {
        int old_framebuffer = 0;
        gl_get_integerv(GL_READ_FRAMEBUFFER_BINDING, &old_framebuffer);
        gl_bind_framebuffer(GL_READ_FRAMEBUFFER, picture);
        gl_blit_framebuffer(0, 0, (int)cover[2], (int)cover[3], x0, y0, x1, y1, GL_COLOR_BUFFER_BIT, GL_LINEAR);
        gl_bind_framebuffer(GL_READ_FRAMEBUFFER, (unsigned int)old_framebuffer);
    }
}

static void load_picture(void *lib, const char *file) {
    gl_get_integerv = gl(lib, "glGetIntegerv");
    gl_gen_textures = gl(lib, "glGenTextures");
    gl_bind_texture = gl(lib, "glBindTexture");
    gl_tex_image = gl(lib, "glTexImage2D");
    gl_gen_framebuffers = gl(lib, "glGenFramebuffers");
    gl_bind_framebuffer = gl(lib, "glBindFramebuffer");
    gl_framebuffer_texture = gl(lib, "glFramebufferTexture2D");
    gl_check_framebuffer = gl(lib, "glCheckFramebufferStatus");
    gl_blit_framebuffer = gl(lib, "glBlitFramebuffer");
    if (!gl_get_integerv || !gl_gen_textures || !gl_bind_texture || !gl_tex_image || !gl_gen_framebuffers || !gl_bind_framebuffer
        || !gl_framebuffer_texture || !gl_check_framebuffer || !gl_blit_framebuffer) return;
    const size_t size = (size_t)cover[2] * (size_t)cover[3] * 4;
    FILE *f = fopen(file, "rb");
    pixels = f ? malloc(size) : NULL;
    if (pixels && fread(pixels, 1, size, f) != size) {
        free(pixels);
        pixels = NULL;
    }
    if (f) fclose(f);
    if (!pixels) fprintf(stderr, "linuxwolf chat cover: cannot read %s, using a plain box\n", file);
}

bool gsr_plugin_init(const init_params *params, init_return *ret) {
    const char *s = getenv("LINUXWOLF_COVER");
    if (!s || sscanf(s, "%lf,%lf,%lf,%lf,%lf,%lf", &cover[0], &cover[1], &cover[2], &cover[3], &cover[4], &cover[5]) != 6 || cover[2] < 1 || cover[3] < 1 || cover[4] <= 0 || cover[5] <= 0) {
        fprintf(stderr, "linuxwolf chat cover: LINUXWOLF_COVER is missing or invalid\n");
        return false;
    }
    /* graphics_api: 0 = EGL with OpenGL ES, 1 = GLX with desktop OpenGL */
    void *lib = params->graphics_api == 0 ? dlopen("libGLESv2.so.2", RTLD_NOW) : dlopen("libGL.so.1", RTLD_NOW);
    gl_enable = gl(lib, "glEnable");
    gl_disable = gl(lib, "glDisable");
    gl_scissor = gl(lib, "glScissor");
    gl_clear_color = gl(lib, "glClearColor");
    gl_clear = gl(lib, "glClear");
    gl_get_floatv = gl(lib, "glGetFloatv");
    if (!gl_enable || !gl_disable || !gl_scissor || !gl_clear_color || !gl_clear || !gl_get_floatv) return false;
    const char *c = getenv("LINUXWOLF_COVER_COLOR");
    unsigned int rgb = 0;
    if (c && sscanf(c, "%6x", &rgb) == 1) {
        color[0] = (rgb >> 16 & 255) / 255.0f;
        color[1] = (rgb >> 8 & 255) / 255.0f;
        color[2] = (rgb & 255) / 255.0f;
    }
    const char *image = getenv("LINUXWOLF_COVER_IMAGE");
    if (image && *image) load_picture(lib, image);
    ret->name = "linuxwolf_chat_cover";
    ret->version = 1;
    ret->draw = draw;
    return true;
}

void gsr_plugin_deinit(void *userdata) { (void)userdata; }
