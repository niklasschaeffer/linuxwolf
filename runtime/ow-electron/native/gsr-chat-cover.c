/*
 * gpu-screen-recorder plugin: paints one black rectangle over the recorded
 * picture, so the game's chat window is not in the video.
 *
 *   LINUXWOLF_COVER=x,y,width,height,video_width,video_height
 *
 * The rectangle is given in pixels of a video_width x video_height picture and
 * scaled to the real one. Built on first use by src/recorder/backend.js:
 *   cc -shared -fPIC -O2 -o gsr-chat-cover.so gsr-chat-cover.c -ldl
 *
 * If the rectangle cannot be painted, loading fails and with it the
 * recording: a video that shows the chat anyway would be worse.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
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

static void (*gl_enable)(unsigned int);
static void (*gl_disable)(unsigned int);
static void (*gl_scissor)(int, int, int, int);
static void (*gl_clear_color)(float, float, float, float);
static void (*gl_clear)(unsigned int);
static void (*gl_get_floatv)(unsigned int, float *);

static double cover[6];

static void *gl(void *lib, const char *name) {
    void *f = lib ? dlsym(lib, name) : NULL;
    if (!f) fprintf(stderr, "linuxwolf chat cover: %s not found\n", name);
    return f;
}

static void draw(const draw_params *p, void *userdata) {
    (void)userdata;
    const double sx = p->width / cover[4], sy = p->height / cover[5];
    float old[4] = {0, 0, 0, 0};
    gl_get_floatv(GL_COLOR_CLEAR_VALUE, old);
    gl_enable(GL_SCISSOR_TEST);
    /* gpu-screen-recorder keeps the top row of the picture at y = 0. */
    gl_scissor((int)(cover[0] * sx), (int)(cover[1] * sy), (int)(cover[2] * sx + 1), (int)(cover[3] * sy + 1));
    gl_clear_color(0, 0, 0, 1);
    gl_clear(GL_COLOR_BUFFER_BIT);
    gl_disable(GL_SCISSOR_TEST);
    gl_clear_color(old[0], old[1], old[2], old[3]);
}

bool gsr_plugin_init(const init_params *params, init_return *ret) {
    const char *s = getenv("LINUXWOLF_COVER");
    if (!s || sscanf(s, "%lf,%lf,%lf,%lf,%lf,%lf", &cover[0], &cover[1], &cover[2], &cover[3], &cover[4], &cover[5]) != 6 || cover[4] <= 0 || cover[5] <= 0) {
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
    ret->name = "linuxwolf_chat_cover";
    ret->version = 1;
    ret->draw = draw;
    return true;
}

void gsr_plugin_deinit(void *userdata) { (void)userdata; }
